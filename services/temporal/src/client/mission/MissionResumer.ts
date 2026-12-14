import {
  logger,
  Plan,
  PlanSchema,
  sanitizeAgentMessage,
  Stage7Error,
  httpRequest as sharedHttpRequest,
  interServiceTimeoutMs as sharedInterServiceTimeoutMs,
} from '@stage7/shared';
import { MissionActivityCheckpoint, MissionPendingInteraction, WorkflowInput } from '../../types/workflow';
import { MissionTerminationRequestedError } from '../../types/missionControl';
import { getMissionResumeProgress } from '../../recovery/missionProgress';
import { MissionOrchestrator } from '../../planner/MissionOrchestrator';
import { MissionAwaitingInputError } from '../MissionClient';
import { MissionPersistence, PersistedMissionControlRecord } from './MissionPersistence';
import { RecoveryLeaseManager } from './RecoveryLeaseManager';
import { MissionEventBroadcaster, MissionStarter } from './MissionStarter';

export { MissionTerminationRequestedError };

function failedToolOutput(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (typeof value === 'string') {
    try {
      return failedToolOutput(JSON.parse(value), depth + 1);
    } catch {
      return false;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const output = value as Record<string, unknown>;
  return output.success === false || output.isError === true || output.status === 'failed'
    || (typeof output.error === 'string' && output.error.trim().length > 0)
    || ['output', 'data', 'result'].some((key) => failedToolOutput(output[key], depth + 1));
}

function normalizeSecretName(name: string): string {
  return name.toLocaleLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Common alternate names for frequently used credential keys. Used to match
 * names a user mentions in a reply (or that tool/config metadata declares) to
 * the logical keys of a credential request, beyond exact and normalized match.
 */
const COMMON_CREDENTIAL_ALIASES: Record<string, string[]> = {
  apiToken: ['api_token', 'apikey', 'api key', 'access_token', 'accessToken'],
  smtp_host: ['smtp host', 'smtphost', 'smtpHost'],
  smtp_user: ['smtp user', 'smtpuser', 'smtpUser', 'username'],
  smtp_pass: ['smtp pass', 'smtppass', 'smtpPass', 'password', 'pass'],
  token: ['api_token', 'access_token', 'apikey'],
  username: ['user', 'login'],
  password: ['pass', 'pwd'],
};

function candidateSecretNames(key: string, extraNames: string[] = [], tool?: { id?: string; name?: string }): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (name: string) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  for (const name of extraNames) add(name);
  // The value an operator saved for this tool (Tools → Configure, or Mission
  // Room's secure form) is stored as `tool:<toolId>:<key>`; when the entry was
  // saved under the display name instead of the id, the id alone never finds it.
  const toolNames = [tool?.id, tool?.name]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter((value) => value.length > 0)
    .filter((value) => !/[/\\]/.test(value));
  for (const toolName of toolNames) add(`tool:${toolName}:${key}`);
  add(`secret:${key}`);
  add(key);
  const normalizedKey = normalizeSecretName(key);
  if (normalizedKey) {
    // `accountSid` may have been stored as `account_sid`: offer the underscore form.
    const snake = key
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .toLowerCase();
    for (const toolName of toolNames) add(`tool:${toolName}:${snake}`);
  }
  const aliases = COMMON_CREDENTIAL_ALIASES[key];
  if (aliases) for (const alias of aliases) add(alias);
  return out;
}

function credentialKeyForMention(
  mention: string,
  missingCredentials: Array<{ key: string }>,
): string | undefined {
  const norm = normalizeSecretName(mention);
  // Pass 1: exact or alias match on the normalized forms.
  for (const { key } of missingCredentials) {
    if (normalizeSecretName(key) === norm) return key;
    const aliases = COMMON_CREDENTIAL_ALIASES[key];
    if (aliases && aliases.some((alias) => normalizeSecretName(alias) === norm)) return key;
  }
  // Pass 2: a user-stated secret name may be prefixed/suffixed (e.g.
  // `prod-smtp-host` for key `smtp_host`), so match by containment either way.
  for (const { key } of missingCredentials) {
    const keyNorm = normalizeSecretName(key);
    if (keyNorm && (norm.includes(keyNorm) || keyNorm.includes(norm))) return key;
  }
  return undefined;
}

export interface CredentialReplyParse {
  /** key -> supplied value: a plaintext value, a `secret:<name>` reference, or a `vault://...` reference */
  values: Record<string, string>;
  /** missing-credential keys the reply does not address */
  unresolved: string[];
}

function parseCredentialResponse(
  response: string,
  missingCredentials: Array<{ key: string; label: string }>,
): CredentialReplyParse {
  const values: Record<string, string> = {};
  const assigned = new Set<string>();

  const assign = (key: string, value: string) => {
    if (!assigned.has(key)) {
      values[key] = value;
      assigned.add(key);
    }
  };

  const text = response.trim();

  // 1. JSON object fragment: {"key": "value", ...}
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const { key } of missingCredentials) {
        const value = (parsed as Record<string, unknown>)[key];
        if (typeof value === 'string' && value.trim()) assign(key, value);
      }
    }
  } catch {
    // Not JSON; fall through to textual parsing.
  }

  // 2. Explicit secret references: secret:<name>
  for (const match of text.matchAll(/secret:\s*([A-Za-z0-9._-]+)/gi)) {
    const key = credentialKeyForMention(match[1], missingCredentials);
    if (key) assign(key, `secret:${match[1]}`);
  }

  // 3. Vault references: vault://<id>. Unambiguous only when a single
  //    credential is missing; otherwise the reply does not say which key it is for.
  const vaultRefs = [...text.matchAll(/vault:\/\/[A-Za-z0-9._-]+/gi)].map((match) => match[0]);
  if (missingCredentials.length === 1 && vaultRefs.length > 0) {
    assign(missingCredentials[0].key, vaultRefs[0]);
  }

  // 4. key: value / key=value pairs for keys not yet addressed.
  for (const { key } of missingCredentials) {
    if (assigned.has(key)) continue;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(?:^|[\\s,;(>])\\s*${escaped}\\s*[:=]\\s*([^\\s,;}]+)`, 'gi');
    const match = pattern.exec(text);
    if (match && match[1]) assign(key, match[1]);
  }

  // 5. A single missing credential answered with a plain token. An explanatory
  //    sentence is never treated as a secret value.
  if (missingCredentials.length === 1 && assigned.size === 0) {
    const [single] = missingCredentials;
    const token = text.replace(/^["']|["']$/g, '').trim();
    if (
      token
      && !/\s/.test(token)
      && !/^(already|configured|set|done|ready|ok|yes|no|none|null)\b/i.test(token)
    ) {
      assign(single.key, token);
    }
  }

  const unresolved = missingCredentials.map(({ key }) => key).filter((key) => !assigned.has(key));
  return { values, unresolved };
}

export interface ConfiguredCredentialReferencesOptions {
  candidateNames?: Record<string, string[]>;
  /** Identity of the requesting tool, used to find `tool:<id|name>:<key>` entries. */
  tool?: { id?: string; name?: string };
  headers?: Record<string, string>;
  httpRequest?: typeof sharedHttpRequest;
  interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs;
}

async function configuredCredentialReferences(
  toolId: string,
  missingCredentials: Array<{ key: string; label: string }>,
  options: ConfiguredCredentialReferencesOptions = {},
): Promise<Record<string, string>> {
  const httpRequest = options.httpRequest ?? sharedHttpRequest;
  const interServiceTimeoutMs = options.interServiceTimeoutMs ?? sharedInterServiceTimeoutMs;
  const vaultUrl = (process.env.VAULT_URL || 'http://vault:4000').replace(/\/+$/, '');
  const references: Record<string, string> = {};
  const unresolved: Array<{ key: string; label: string }> = [];
  const forwardHeaders: Record<string, string> = {};
  if (options.headers) {
    const auth = options.headers.authorization;
    if (typeof auth === 'string' && auth.trim().length > 0) forwardHeaders.authorization = auth;
    const tenant = options.headers['x-stage7-tenant-id'];
    if (typeof tenant === 'string' && tenant.trim().length > 0) forwardHeaders['x-stage7-tenant-id'] = tenant;
  }

  for (const { key, label } of missingCredentials) {
    const candidates = candidateSecretNames(key, options.candidateNames?.[key] ?? [], options.tool);
    let found = false;
    for (const secretName of candidates) {
      let secret: { id?: unknown } | undefined;
      for (const tenantQuery of ['', '?tenantId=system']) {
        const url = new URL(
          `/api/vault/secrets/name/${encodeURIComponent(secretName)}${tenantQuery}`,
          vaultUrl,
        );
        const response = await httpRequest(String(url), { timeoutMs: interServiceTimeoutMs(), headers: forwardHeaders });
        if (!response.ok) continue;
        secret = await response.json() as { id?: unknown };
        break;
      }
      if (!secret) continue;
      if (typeof secret.id !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(secret.id)) continue;
      references[key] = `vault://${secret.id}`;
      found = true;
      break;
    }
    if (!found) unresolved.push({ key, label });
  }

  if (unresolved.length > 0) {
    throw new Error(
      `Could not resolve configured credentials for tool "${toolId}": missing values for `
      + unresolved.map(({ key, label }) => `${key} (${label ?? key})`).join(', ')
      + '. Configure them in Vault/Tools or supply them in your reply.',
    );
  }
  return references;
}

function sanitizeActionReceipts(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  const sanitized: Record<string, unknown>[] = [];
  for (const receipt of value) {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) continue;
    const r = receipt as Record<string, unknown>;
    if (typeof r.toolId !== 'string' || !r.toolId.trim()) continue;
    if (typeof r.isError !== 'boolean') continue;
    if (typeof r.content !== 'string') continue;
    if (r.actionKey !== undefined && (typeof r.actionKey !== 'string' || !/^[a-f0-9]{64}$/i.test(r.actionKey))) continue;
    if (r.fallbackForToolId !== undefined && (typeof r.fallbackForToolId !== 'string' || !r.fallbackForToolId.trim())) continue;
    if (r.resolvedToolId !== undefined && (typeof r.resolvedToolId !== 'string' || !r.resolvedToolId.trim())) continue;
    if (r.executionId !== undefined && (typeof r.executionId !== 'string' || !r.executionId.trim())) continue;
    if (r.operation !== undefined && (typeof r.operation !== 'string' || !r.operation.trim())) continue;
    if (r.providerRequestId !== undefined && (typeof r.providerRequestId !== 'string' || !r.providerRequestId.trim())) continue;
    if (r.outcomeKnown !== undefined && typeof r.outcomeKnown !== 'boolean') continue;
    if (r.reconciliation !== undefined && (typeof r.reconciliation !== 'object' || !r.reconciliation || Array.isArray(r.reconciliation))) continue;
    if (r.binding !== undefined && (typeof r.binding !== 'object' || !r.binding || Array.isArray(r.binding))) continue;
    // The executor's failure verdict is structured data the agent uses to adapt;
    // it must survive sanitisation, only shape-checked.
    if (r.classified !== undefined && (typeof r.classified !== 'object' || !r.classified || Array.isArray(r.classified))) continue;
    if (r.outcome !== undefined && !['success', 'failure', 'denied', 'question_asked', 'permission_required'].includes(String(r.outcome))) continue;
    sanitized.push(r);
  }
  return sanitized;
}

export type ParseCredentialResponseFn = typeof parseCredentialResponse;
export type SanitizeActionReceiptsFn = typeof sanitizeActionReceipts;
export type FailedToolOutputFn = typeof failedToolOutput;
export type ConfiguredCredentialReferencesFn = typeof configuredCredentialReferences;

export { parseCredentialResponse, sanitizeActionReceipts, configuredCredentialReferences, failedToolOutput };

export interface MissionResumerHelpers {
  parseCredentialResponse?: ParseCredentialResponseFn;
  sanitizeActionReceipts?: SanitizeActionReceiptsFn;
  configuredCredentialReferences?: ConfiguredCredentialReferencesFn;
  failedToolOutput?: FailedToolOutputFn;
  hasDirectMissionRun?: (missionId: string) => boolean;
  clearDirectMissionRun?: (missionId: string) => void;
  getActiveOrchestrator?: (missionId: string) => unknown;
  loadPersistedCheckpoint?: (
    missionId: string,
    pendingInteraction?: MissionPendingInteraction,
  ) => Promise<MissionActivityCheckpoint | undefined>;
}

export interface MissionResumerDeps extends MissionResumerHelpers {
  missionPersistence: MissionPersistence;
  recoveryLeaseManager: RecoveryLeaseManager;
  missionStarter: MissionStarter;
  eventBroadcaster: MissionEventBroadcaster;
  httpRequest?: typeof sharedHttpRequest;
  interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs;
}

export class MissionResumer {
  private readonly missionPersistence: MissionPersistence;
  private readonly recoveryLeaseManager: RecoveryLeaseManager;
  private readonly missionStarter: MissionStarter;
  private readonly eventBroadcaster: MissionEventBroadcaster;
  private readonly httpRequest: typeof sharedHttpRequest;
  private readonly interServiceTimeoutMs: typeof sharedInterServiceTimeoutMs;
  private readonly parseCredentialResponse: ParseCredentialResponseFn;
  private readonly sanitizeActionReceipts: SanitizeActionReceiptsFn;
  private readonly configuredCredentialReferences: ConfiguredCredentialReferencesFn;
  private readonly failedToolOutput: FailedToolOutputFn;
  private readonly hasDirectMissionRunDep?: (missionId: string) => boolean;
  private readonly clearDirectMissionRunDep?: (missionId: string) => void;
  private readonly getActiveOrchestrator?: (missionId: string) => unknown;
  private readonly persistedCheckpointLoader?: (
    missionId: string,
    pendingInteraction?: MissionPendingInteraction,
  ) => Promise<MissionActivityCheckpoint | undefined>;

  constructor(deps: MissionResumerDeps);
  constructor(
    missionPersistence: MissionPersistence,
    recoveryLeaseManager: RecoveryLeaseManager,
    missionStarter: MissionStarter,
    eventBroadcaster: MissionEventBroadcaster,
    httpRequest?: typeof sharedHttpRequest,
    interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs,
    helpers?: MissionResumerHelpers,
  );
  constructor(
    missionPersistenceOrDeps: MissionPersistence | MissionResumerDeps,
    recoveryLeaseManager?: RecoveryLeaseManager,
    missionStarter?: MissionStarter,
    eventBroadcaster?: MissionEventBroadcaster,
    httpRequestArg?: typeof sharedHttpRequest,
    interServiceTimeoutMsArg?: typeof sharedInterServiceTimeoutMs,
    helpersArg?: MissionResumerHelpers,
  ) {
    const deps: MissionResumerDeps = (
      missionPersistenceOrDeps
      && typeof missionPersistenceOrDeps === 'object'
      && 'missionPersistence' in missionPersistenceOrDeps
    )
      ? missionPersistenceOrDeps as MissionResumerDeps
      : {
          missionPersistence: missionPersistenceOrDeps as MissionPersistence,
          recoveryLeaseManager: recoveryLeaseManager as RecoveryLeaseManager,
          missionStarter: missionStarter as MissionStarter,
          eventBroadcaster: eventBroadcaster as MissionEventBroadcaster,
          httpRequest: httpRequestArg,
          interServiceTimeoutMs: interServiceTimeoutMsArg,
          ...(helpersArg ?? {}),
        };
    this.missionPersistence = deps.missionPersistence;
    this.recoveryLeaseManager = deps.recoveryLeaseManager;
    this.missionStarter = deps.missionStarter;
    this.eventBroadcaster = deps.eventBroadcaster;
    this.httpRequest = deps.httpRequest ?? sharedHttpRequest;
    this.interServiceTimeoutMs = deps.interServiceTimeoutMs ?? sharedInterServiceTimeoutMs;
    this.parseCredentialResponse = deps.parseCredentialResponse ?? parseCredentialResponse;
    this.sanitizeActionReceipts = deps.sanitizeActionReceipts ?? sanitizeActionReceipts;
    this.failedToolOutput = deps.failedToolOutput ?? failedToolOutput;
    this.configuredCredentialReferences = deps.configuredCredentialReferences
      ?? ((toolId, missingCredentials, options = {}) => configuredCredentialReferences(
        toolId,
        missingCredentials,
        {
          ...options,
          httpRequest: options.httpRequest ?? this.httpRequest,
          interServiceTimeoutMs: options.interServiceTimeoutMs ?? this.interServiceTimeoutMs,
        },
      ));
    this.hasDirectMissionRunDep = deps.hasDirectMissionRun;
    this.clearDirectMissionRunDep = deps.clearDirectMissionRun;
    this.getActiveOrchestrator = deps.getActiveOrchestrator;
    this.persistedCheckpointLoader = deps.loadPersistedCheckpoint;
  }

  private isDirectMissionRun(missionId: string): boolean {
    if (this.hasDirectMissionRunDep) return this.hasDirectMissionRunDep(missionId);
    const starter = this.missionStarter as MissionStarter & {
      hasDirectMissionRun?: (missionId: string) => boolean;
    };
    return typeof starter.hasDirectMissionRun === 'function'
      ? starter.hasDirectMissionRun(missionId)
      : false;
  }

  private clearDirectMissionRunEntry(missionId: string): void {
    if (this.clearDirectMissionRunDep) {
      this.clearDirectMissionRunDep(missionId);
      return;
    }
    const starter = this.missionStarter as MissionStarter & {
      clearDirectMissionRun?: (missionId: string) => void;
    };
    if (typeof starter.clearDirectMissionRun === 'function') {
      starter.clearDirectMissionRun(missionId);
    }
  }

  /**
   * Persists a stop that is NOT a mission failure: the mission stays resumable (status
   * `incomplete`) so it can continue from its saved progress once the transient cause is
   * gone. Used for every failure except LLM exhaustion.
   */
  async recordRecoverableStop(
    input: WorkflowInput,
    workflowId: string,
    error: string,
    startTime: number,
  ): Promise<void> {
    await this.missionPersistence.persistMissionState({
      missionId: input.missionId,
      tenantId: input.tenantId || '',
      assistantId: input.assistantId || '',
      status: 'incomplete',
      controlState: 'running',
      currentStep: 0,
      totalSteps: 1,
      history: [{ step: 0, status: 'incomplete' as const, startedAt: startTime, completedAt: Date.now(), error }],
      input,
      error,
      startedAt: startTime,
      completedAt: Date.now(),
      createdAt: startTime,
      updatedAt: Date.now(),
    });
    await this.eventBroadcaster.broadcastMissionUpdate({
      type: 'mission_incomplete',
      missionId: input.missionId,
      workflowId,
      status: 'incomplete',
      error,
      data: {
        reason: sanitizeAgentMessage(error, '').text
          || 'A temporary service problem interrupted the mission. It can continue from its saved progress.',
        recoverable: true,
      },
    });
  }

  async pauseMission(workflowId: string): Promise<'pausing' | 'paused'> {
    const missionId = workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;
    const record: PersistedMissionControlRecord | null = await this.missionPersistence.getPersistedMissionControlRecord(missionId);
    if (!record) throw new Error(`Mission ${missionId} was not found`);
    if (record.status === 'paused' || record.controlState === 'paused') return 'paused';
    if (record.status !== 'running') {
      throw new Error(`Cannot pause mission ${missionId} while it is ${record.status || 'unknown'}`);
    }
    if (record.controlState === 'terminate_requested' || record.controlState === 'terminated') {
      throw new Error(`Cannot pause mission ${missionId} while termination is pending`);
    }
    if (record.controlState !== 'pause_requested') {
      await this.missionPersistence.updatePersistedMissionControl(missionId, 'running', 'pause_requested');
    }
    return 'pausing';
  }

  async resumeMission(
    workflowId: string,
    continuation: {
      clarificationAnswers?: string[];
      interactionResponse?: string;
      useConfiguredCredentials?: boolean;
      continueWithMessage?: boolean;
      permissionDecision?: 'granted' | 'denied';
      permissionScope?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<'running' | 'resuming'> {
    const missionId = workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;
    const record: PersistedMissionControlRecord | null = await this.missionPersistence.getPersistedMissionControlRecord(missionId);
    if (!record) throw new Error(`Mission ${missionId} was not found`);
    if (record.controlState === 'terminate_requested' || record.controlState === 'terminated') {
      throw new Error(`Cannot resume mission ${missionId} while termination is pending`);
    }
    let pendingInteraction = record.output?.outputs?.pendingInteraction;
    if (pendingInteraction?.actionReceipts) {
      pendingInteraction = {
        ...pendingInteraction,
        actionReceipts: this.sanitizeActionReceipts(pendingInteraction.actionReceipts) as typeof pendingInteraction.actionReceipts,
      };
    }
    if (
      record.status === 'running'
      && !pendingInteraction
      && record.controlState !== 'pause_requested'
      && record.controlState !== 'paused'
    ) {
      return 'running';
    }
    const hasUserMessage = Boolean(continuation.interactionResponse?.trim());
    const isTerminalState = record.status === 'completed' || record.status === 'canceled';
    const allowedResumeStates = [
      'pending',
      'paused',
      'awaiting_review',
      'failed',
      'incomplete',
    ];
    const canResumeFromTerminal = isTerminalState && hasUserMessage;
    const isAllowedState = allowedResumeStates.includes(record.status || '')
      || (record.status === 'running' && pendingInteraction)
      || record.controlState === 'pause_requested'
      || record.controlState === 'paused'
      || canResumeFromTerminal;

    if (!isAllowedState) {
      throw new Error(`Cannot resume mission ${missionId} while it is ${record.status || 'unknown'}`);
    }

    if (this.isDirectMissionRun(missionId)) {
      const orchestratorActive = this.getActiveOrchestrator
        ? this.getActiveOrchestrator(missionId)
        : MissionOrchestrator.getActive(missionId);
      if (orchestratorActive) {
        if (pendingInteraction) {
          throw new MissionAwaitingInputError(pendingInteraction.question);
        }
        await this.missionPersistence.updatePersistedMissionControl(missionId, 'running', 'running');
        return 'running';
      }
      // Orchestrator has finished (e.g. after a user interruption) but the
      // direct-run set has not been cleaned up yet; clear it so resume can proceed.
      this.clearDirectMissionRunEntry(missionId);
    }

    const input = record.input;
    if (
      !input
      || typeof input !== 'object'
      || input.missionId !== missionId
      || typeof input.prompt !== 'string'
    ) {
      throw new Error(`Cannot resume mission ${missionId}: persisted workflow input is invalid`);
    }
    let interactionResponse = continuation.interactionResponse?.trim();
    if (
      pendingInteraction?.kind === 'user_input'
      && pendingInteraction.credentialRequest
      && !interactionResponse
      && !continuation.useConfiguredCredentials
    ) {
      continuation.useConfiguredCredentials = true;
    }
    if (
      pendingInteraction?.kind === 'user_input'
      && !interactionResponse
      && !continuation.useConfiguredCredentials
    ) {
      throw new MissionAwaitingInputError(pendingInteraction.question);
    }
    if (
      pendingInteraction?.kind === 'user_input'
      && !interactionResponse
      && continuation.useConfiguredCredentials
      && !pendingInteraction.credentialRequest
    ) {
      // The operator configured the missing service or capability outside the
      // mission (Tools configuration, a re-run of the setup) and asked the
      // mission to continue instead of answering a question.
      interactionResponse = 'The user supplied the requested service or configuration outside the mission. Retry the blocked work and verify the result.';
    }
    if (
      pendingInteraction?.kind === 'user_input'
      && pendingInteraction.credentialRequest
      && !continuation.continueWithMessage
      && (interactionResponse || continuation.useConfiguredCredentials)
    ) {
      const credentialRequest = pendingInteraction.credentialRequest;
      const { toolId, toolName, executionId, missingCredentials } = credentialRequest;
      const labelByKey = new Map(missingCredentials.map(({ key, label }) => [key, label]));

      let credentials: Record<string, string>;

      if (interactionResponse) {
        const parsed = this.parseCredentialResponse(interactionResponse, missingCredentials);
        const values: Record<string, string> = {};
        const unresolved: string[] = [];

        for (const { key } of missingCredentials) {
          const supplied = parsed.values[key];
          if (supplied === undefined) {
            unresolved.push(key);
            continue;
          }
          if (/^secret:/i.test(supplied)) {
            // The user pointed to an existing secret by name: resolve it via Vault.
            const secretName = supplied.slice('secret:'.length);
            const resolved = await this.configuredCredentialReferences(toolId, [{ key, label: labelByKey.get(key) ?? key }], {
              candidateNames: { [key]: [secretName] },
              tool: { id: toolId, name: toolName },
              headers: continuation.headers,
            });
            values[key] = resolved[key];
          } else {
            // Plaintext value or an already-qualified vault:// reference: pass it through.
            values[key] = supplied;
          }
        }

        // Per-key configured fallback: replies that only say the values are already
        // configured (or leave some keys unaddressed) are resolved from storage under
        // each key's own name, normalized form, and common aliases.
        for (const key of [...unresolved]) {
          try {
            const resolved = await this.configuredCredentialReferences(toolId, [{ key, label: labelByKey.get(key) ?? key }], {
              tool: { id: toolId, name: toolName },
              headers: continuation.headers,
            });
            if (resolved[key] !== undefined) {
              values[key] = resolved[key];
              unresolved.splice(unresolved.indexOf(key), 1);
            }
          } catch {
            // Leave the key unresolved so the error below names it specifically.
          }
        }

        if (unresolved.length > 0) {
          throw new Error(
            `Could not resolve credentials for tool "${toolName}": missing values for `
            + unresolved.map((key) => `${key} (${labelByKey.get(key) ?? key})`).join(', ')
            + '. Provide the values or point to existing secrets (secret:<name> or vault://...).',
          );
        }
        credentials = values;
      } else {
        try {
          credentials = await this.configuredCredentialReferences(toolId, missingCredentials, {
            tool: { id: toolId, name: toolName },
            headers: continuation.headers,
          });
        } catch {
          logger.warn({ toolId, toolName, missingCredentials }, 'Configured credentials not found in vault; continuing without resolved credentials');
          credentials = {};
        }
      }
      const toolExecutorUrl = (process.env.TOOL_EXECUTOR_URL || 'http://tool-executor:3500').replace(/\/+$/, '');
      let execution: {
        status?: string;
        toolId?: string;
        output?: unknown;
        error?: string;
        outcomeKnown?: boolean;
        reconciliation?: { outcomeKnown?: boolean };
        classified?: { category?: string; owner?: string; remediation?: string };
        request?: { missingCredentials?: Array<{ label?: string; key?: string }> };
        details?: { code?: string };
      } | undefined;
      try {
        const response = await this.httpRequest(
        `${toolExecutorUrl}/api/tool-executor/executions/${encodeURIComponent(credentialRequest.executionId)}/credentials`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ credentials }),
          timeoutMs: this.interServiceTimeoutMs(),
        },
      );
      const bodyText = await response.text();
      try {
        execution = JSON.parse(bodyText) as typeof execution;
      } catch {
        throw new Stage7Error(
          `The Tool Executor returned an invalid credential submission response (${response.status}).`,
          response.status >= 400 && response.status < 500 ? 422 : 502,
        );
      }
      if (response.status === 409 && execution?.details?.code === 'EXECUTION_RECORD_UNAVAILABLE') {
        if (missingCredentials.some(({ key }) => !credentials[key])) {
          throw new Stage7Error(
            `The requested values for "${toolName}" could not be found. Configure them in Vault or Tools before continuing.`,
            422,
          );
        }
        const actionKey = pendingInteraction.actionReceipts?.find(
          (receipt) => receipt.toolId === toolId && receipt.outcome === 'question_asked',
        )?.actionKey || executionId.match(/:([a-f0-9]{64})$/i)?.[1];
        if (!actionKey) {
          throw new Stage7Error(
            `The original "${toolName}" execution record is unavailable and its outcome cannot be verified. Check the destination before attempting this action again.`,
            409,
          );
        }
        logger.warn({ executionId, toolId }, 'Credential request execution record unavailable; continuing with an unknown outcome');
        execution = {
          status: 'completed',
          toolId,
          output: { error: 'The original execution record is unavailable; the action outcome is unknown.' },
          outcomeKnown: false,
        };
      } else if (!execution || !response.ok || execution.status !== 'completed') {
        const remaining = execution?.request?.missingCredentials
          ?.map((credential) => credential.label || credential.key)
          .filter((value): value is string => typeof value === 'string');
        const detail = remaining?.length
          ? ` Still missing: ${remaining.join(', ')}.`
          : '';
        // The user's values were supplied but the tool run did not complete.
        // Distinguish the two very different situations so the message tells the
        // operator what to actually do:
        //  - some required values are still missing -> finish the secure form;
        //  - every value was supplied and the tool itself refused (e.g. the
        //    provider rejected the credentials, or its service is down) -> the
        //    saved credentials are wrong or the provider is unavailable; retrying
        //    the same form will not help.
        const cause = execution?.error || `Credential submission failed (${response.status})`;
        // The Tool Executor classifies every failure by WHO can fix it. Show that
        // to the operator instead of a generic "did not complete": a provider-auth
        // rejection needs different credentials, a documented provider rule needs
        // the provider, and a plugin defect the executor already tried to heal.
        const ownerHint: Record<string, string> = {
          user: 'The provider rejected the supplied credentials; update them in Tools and retry.',
          agent: 'The input was rejected; change the offending value and retry.',
          self: 'The tool executor attempted an automatic repair; if this persists the tool needs review.',
          provider: 'The provider refused this operation under its own rules; changing inputs or code will not help.',
          none: 'The cause could not be attributed; report this exact message.',
        };
        const classification = execution?.classified;
        const hint = classification?.owner ? ownerHint[classification.owner] : undefined;
        const message = remaining?.length
          ? `${credentialRequest.toolName} still needs: ${remaining.join(', ')}.`
          : `${credentialRequest.toolName} did not complete: ${cause}.${hint ? ` ${hint}` : ''}`;
        throw new Stage7Error(
          message,
          response.status >= 500 ? 502 : response.status === 409 ? 409 : 422,
          {
            executionId: credentialRequest.executionId,
            toolId: credentialRequest.toolId,
            ...(classification ? { classification } : {}),
          },
        );
      }
      } catch (error) {
        logger.warn(
          { executionId: credentialRequest.executionId, error: error instanceof Error ? error.message : String(error) },
          'Credential submission failed; leaving the mission interrupted',
        );
        if (error instanceof Stage7Error) throw error;
        throw new Stage7Error(
          `Credential submission failed for tool "${credentialRequest.toolName}": ${error instanceof Error ? error.message : String(error)}`,
          502,
          { executionId: credentialRequest.executionId },
        );
      }
      if (execution) {
        const actionReceipt = (pendingInteraction.actionReceipts || []).find(
          (receipt) => receipt.toolId === credentialRequest.toolId && receipt.outcome === 'question_asked',
        );
      const actionKey = actionReceipt?.actionKey || credentialRequest.executionId.match(/:([a-f0-9]{64})$/i)?.[1];
      const outcomeUnknown = execution.outcomeKnown === false || execution.reconciliation?.outcomeKnown === false;
      const failed = outcomeUnknown || this.failedToolOutput(execution.output);
      const completedReceipt = {
        toolId: credentialRequest.toolId,
        isError: failed,
        content: JSON.stringify(execution.output ?? { status: execution.status, toolId: credentialRequest.toolId }),
        outcome: failed ? 'failure' as const : 'success' as const,
        ...(outcomeUnknown ? { outcomeKnown: false } : {}),
        // Carry the executor's verdict to the agent. Without it the agent received
        // only the raw provider text and had to guess how to respond.
        ...(execution.classified ? { classified: execution.classified } : {}),
        ...(actionKey ? { actionKey } : {}),
      };
      pendingInteraction = {
        ...pendingInteraction,
        actionReceipts: this.sanitizeActionReceipts([
          ...(pendingInteraction.actionReceipts || []).filter(
            (receipt) => !(receipt.toolId === credentialRequest.toolId && receipt.outcome === 'question_asked'),
          ),
          completedReceipt,
        ]) as typeof pendingInteraction.actionReceipts,
      };
      interactionResponse = outcomeUnknown
        ? `The requested values were saved securely, but the outcome of "${credentialRequest.toolName}" is unknown. Do not repeat the action; investigate its result.`
        : failed
          ? `The requested values were securely supplied, but "${credentialRequest.toolName}" failed: ${execution.error || 'see the recorded result'}. ${execution.classified?.remediation || 'Examine the recorded result and continue with a safe alternative.'}`
          : `The requested values were securely supplied. Tool Executor completed "${credentialRequest.toolName}". Use that verified result and do not repeat the action.`;
      }
    } else if (pendingInteraction?.kind === 'mcp_permission') {
      const decision = continuation.permissionDecision;
      if (!decision || !pendingInteraction.requestId) {
        throw new Error('A permission decision is required for the pending MCP tool request');
      }
      if (continuation.permissionScope && !pendingInteraction.permission?.availableScopes.includes(continuation.permissionScope)) {
        throw new Error('The requested permission scope is not available for this tool');
      }
      const toolExecutorUrl = (process.env.TOOL_EXECUTOR_URL || 'http://tool-executor:3500').replace(/\/+$/, '');
      const response = await this.httpRequest(
        `${toolExecutorUrl}/api/tool-executor/mcp/permission/${encodeURIComponent(pendingInteraction.requestId)}/decide`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            decision,
            ...(continuation.permissionScope ? { scope: continuation.permissionScope } : {}),
            decidedBy: 'mission-user',
          }),
          timeoutMs: this.interServiceTimeoutMs(),
        },
      );
      const bodyText = await response.text();
      let decisionResult: { decision?: string; error?: string };
      try {
        decisionResult = JSON.parse(bodyText) as { decision?: string; error?: string };
      } catch {
        throw new Error(`Tool Executor returned an invalid permission decision response (${response.status})`);
      }
      const expectedStatus = decision === 'denied' ? response.status === 403 : response.ok;
      if (!expectedStatus || decisionResult.decision !== decision) {
        throw new Error(decisionResult.error || `Tool permission decision failed (${response.status})`);
      }
      interactionResponse = decision === 'granted'
        ? `The user granted permission for MCP tool "${pendingInteraction.permission?.toolName || 'the requested tool'}". Continue the task.`
        : `The user denied permission for MCP tool "${pendingInteraction.permission?.toolName || 'the requested tool'}". Do not use it; report the blocker or continue safely without it.`;
    }
    const userMessage = hasUserMessage ? interactionResponse! : undefined;
    const resumeInput: WorkflowInput = {
      ...input,
      ...(continuation.clarificationAnswers
        ? { clarificationAnswers: [...continuation.clarificationAnswers] }
        : {}),
      ...(interactionResponse && !canResumeFromTerminal ? { interactionResponse } : {}),
      ...(userMessage && canResumeFromTerminal ? { userMessages: [userMessage] } : {}),
    };
    const resumedOutput = pendingInteraction && record.output
      ? {
          ...record.output,
          outputs: {
            ...record.output.outputs,
            status: 'running',
            pendingInteraction: undefined,
          },
        }
      : undefined;
    const awaitingClarification = record.output?.outputs?.status === 'awaiting_clarification'
      && Boolean(continuation.clarificationAnswers?.length);
    const checkpoint = (record.status === 'pending' || awaitingClarification) && !canResumeFromTerminal
      ? undefined
      : canResumeFromTerminal
        ? undefined
        : this.persistedCheckpointLoader
          ? await this.persistedCheckpointLoader(missionId, pendingInteraction)
          : await this.loadPersistedCheckpoint(missionId, pendingInteraction);
    const leaseClaimed = await this.recoveryLeaseManager.claimDirectRecoveryLease(missionId);
    if (leaseClaimed === false) {
      throw new Error(`Cannot resume mission ${missionId}: another process still owns its execution lease`);
    }
    try {
      await this.missionPersistence.updatePersistedMissionControl(missionId, 'running', 'running', resumeInput, resumedOutput);
    } catch (error) {
      if (leaseClaimed) await this.recoveryLeaseManager.releaseDirectRecoveryLease(missionId);
      throw error;
    }
    await this.missionStarter.startMission(resumeInput, checkpoint, leaseClaimed === true, true);
    const responsePreview = interactionResponse
      ? interactionResponse.length > 2000
        ? `${interactionResponse.slice(0, 1997)}...`
        : interactionResponse
      : undefined;
    await this.eventBroadcaster.broadcastMissionUpdate({
      type: 'mission_resumed',
      missionId,
      workflowId: `mission-${missionId}`,
      status: 'running',
      timestamp: Date.now(),
    });
    return 'resuming';
  }

  async terminateMission(workflowId: string): Promise<'stopping' | 'canceled' | 'already_finished'> {
    const missionId = workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;
    const record: PersistedMissionControlRecord | null = await this.missionPersistence.getPersistedMissionControlRecord(missionId);
    if (!record) throw new Error(`Mission ${missionId} was not found`);
    if (record.status === 'canceled' || record.controlState === 'terminated') return 'canceled';
    if (record.status !== 'running' && record.status !== 'paused') return 'already_finished';
    if (record.status === 'paused' || record.controlState === 'paused') {
      await this.missionPersistence.updatePersistedMissionControl(missionId, 'canceled', 'terminated');
      await this.eventBroadcaster.broadcastMissionUpdate({
        type: 'mission_canceled',
        missionId,
        workflowId: `mission-${missionId}`,
        status: 'canceled',
        timestamp: Date.now(),
      });
      return 'canceled';
    }
    if (record.controlState !== 'terminate_requested') {
      await this.missionPersistence.updatePersistedMissionControl(missionId, 'running', 'terminate_requested');
    }
    return 'stopping';
  }

  private async loadPersistedCheckpoint(
    missionId: string,
    pendingInteraction?: MissionPendingInteraction,
  ): Promise<MissionActivityCheckpoint | undefined> {
    const plan = await this.loadPersistedPlan(missionId);
    if (!plan) return undefined;
    return {
      ...getMissionResumeProgress(plan).checkpoint,
      ...(pendingInteraction ? { pendingInteraction } : {}),
    };
  }

  private async loadPersistedPlan(missionId: string): Promise<Plan | undefined> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      throw new Error('ARTIFACTS_URL is not configured');
    }
    const response = await this.fetchArtifactsWithRetry(
      `${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}/plan`,
    );
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(`Could not load persisted plan for mission ${missionId} (${response.status})`);
    }
    return PlanSchema.parse(await response.json());
  }

  private async fetchArtifactsWithRetry(
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<Response> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const response = await this.httpRequest(url, { ...init, timeoutMs: this.interServiceTimeoutMs() });
        if (response.status < 500 || attempt === 4) return response;
        lastError = new Error(`Artifacts returned HTTP ${response.status}`);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === 4) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
    }
    throw new Error(`Artifacts request failed after retries: ${lastError?.message || url}`);
  }
}
