import { randomUUID } from 'node:crypto';
import { runWatchActivity } from '../activities/watchActivity';
import { fetchWatchActivity } from '../activities/watchActivity';
import { runMissionDirect } from '../activities/missionActivity';
import { runWatchLoop } from '../workflows/watchLoop';
import { logger, Plan, PlanSchema, sanitizeAgentMessage, httpRequest, interServiceTimeoutMs, llmCallTimeoutMs, HeuristicEntry, getBrainUrl, Stage7Error } from '@stage7/shared';
import { MissionActivityCheckpoint, MissionPendingInteraction, WorkflowInput, WorkflowResult } from '../types/workflow';
import { getMissionResumeProgress } from '../recovery/missionProgress';
import { MissionTerminationRequestedError } from '../types/missionControl';
import { MissionOrchestrator } from '../planner/MissionOrchestrator';
import { DistillationKnowledgeStore } from '../services/DistillationKnowledgeStore';
import { TemporalClient } from './TemporalClient';

const DIRECT_RECOVERY_LEASE_DURATION_MS = 90_000;
const DIRECT_RECOVERY_LEASE_RENEWAL_MS = 30_000;
const DIRECT_MISSION_CONTROL_POLL_MS = 250;

function reviewGapSummary(gap: string): string {
  const friendly = gap.replace(/\baction receipt(s?)\b/gi, 'recorded result$1');
  const complete = sanitizeAgentMessage(friendly, '').text;
  if (complete) return complete.length > 1000 ? `${complete.slice(0, 997)}...` : complete;
  const firstSentence = friendly.split(/(?<=[.!?])\s+/)[0] || '';
  const summary = sanitizeAgentMessage(firstSentence, '').text;
  return summary.length > 1000 ? `${summary.slice(0, 997)}...` : summary;
}

interface PersistedMissionControlRecord {
  missionId?: string;
  status?: string;
  controlState?: 'running' | 'pause_requested' | 'paused' | 'terminate_requested' | 'terminated';
  pendingDeletion?: boolean;
  input?: WorkflowInput;
  output?: { outputs?: { status?: string; pendingInteraction?: MissionPendingInteraction } };
}

function missionIdFromWorkflowId(workflowId: string): string {
  return workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;
}

/**
 * A mission is only failed when no LLM remains able to process prompts. Everything
 * else — service hiccups, fetch failures/timeouts, malformed agent responses, HTTP 5xx
 * from the agent runtime, tool/transport errors — is recoverable and must leave the
 * mission runnable so the orchestrator can retry incrementally.
 */
const LLM_EXHAUSTION_PATTERNS: RegExp[] = [
  /MODEL_SELECTION_EXHAUSTED/i,
  /\bMODEL_EXHAUSTED\b/,
  /exhausted every eligible model/i,
  /no (?:eligible|available) (?:llm|model|provider)/i,
  /all models (?:are )?unavailable/i,
  /no llm (?:provider )?(?:available|configured)/i,
  /model routing made no progress/i,
  /every eligible model was attempted/i,
];

function missionFailureEndState(error: unknown, message: string): 'failed' | 'recoverable' {
  const failureCode = typeof (error as { failureCode?: unknown })?.failureCode === 'string'
    ? (error as { failureCode: string }).failureCode
    : undefined;
  if (failureCode === 'MODEL_EXHAUSTED') return 'failed';
  return LLM_EXHAUSTION_PATTERNS.some((pattern) => pattern.test(message)) ? 'failed' : 'recoverable';
}

function visibleMissionStatus(record: PersistedMissionControlRecord): string {
  if (record.controlState === 'pause_requested') return 'pausing';
  if (record.controlState === 'terminate_requested') return 'canceling';
  if (record.status === 'completed' && record.output?.outputs?.status
    && record.output.outputs.status !== 'completed') {
    return missionStatus(record.output);
  }
  return record.status || 'unknown';
}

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

async function configuredCredentialReferences(
  toolId: string,
  missingCredentials: Array<{ key: string; label: string }>,
  options: {
    candidateNames?: Record<string, string[]>;
    /** Identity of the requesting tool, used to find `tool:<id|name>:<key>` entries. */
    tool?: { id?: string; name?: string };
    headers?: Record<string, string>;
  } = {},
): Promise<Record<string, string>> {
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

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timeout: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`Operation timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timeout));
}

/**
 * True when Temporal refused the start because that workflow id is already running.
 *
 * The scheduler re-offers every enabled watch on every poll, so this is the normal steady-state
 * result once an orchestrator is up. It is a success, not a failure: treating it as a failure made
 * every poll spawn another in-process loop, so a single watch accumulated one non-durable runner per
 * minute, forever, each firing the watch independently.
 */
/**
 * Thrown when a mission is paused on a question and the caller neither answered
 * it nor said that the requested configuration has been supplied. Callers turn
 * this into a conflict response that carries the question back to the user.
 */
export class MissionAwaitingInputError extends Error {
  constructor(readonly question?: string) {
    super('A non-empty response is required for the pending mission question');
    this.name = 'MissionAwaitingInputError';
  }
}

export function isMissionAwaitingInputError(error: unknown): boolean {
  return error instanceof MissionAwaitingInputError
    || (error instanceof Error && error.name === 'MissionAwaitingInputError');
}

export function isWorkflowAlreadyStartedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown };
  if (candidate.name === 'WorkflowExecutionAlreadyStartedError') return true;
  return typeof candidate.message === 'string' && /\balready started\b/i.test(candidate.message);
}

export function missionStatus(result: unknown): WorkflowResult['status'] {
  const outputs = result && typeof result === 'object'
    ? (result as { outputs?: { status?: string } }).outputs
    : undefined;
  if (
    outputs?.status === 'awaiting_review'
    || outputs?.status === 'awaiting_clarification'
    || outputs?.status === 'awaiting_user_input'
    || outputs?.status === 'awaiting_permission'
    || outputs?.status === 'rejected_at_phase'
  ) {
    return 'awaiting_review';
  }
  return outputs?.status === 'completed' ? 'completed' : 'incomplete';
}

interface SingleWatchOutcome {
  status: 'completed' | 'failed';
  output?: unknown;
  error?: string;
  startedAt: number;
  completedAt: number;
}

/**
 * One in-process watch cycle, for the fallback path of the single-shot watch workflow.
 *
 * The durable workflow cannot be invoked directly outside a workflow context, so the fallback calls
 * the activity itself and reports the activity's real outcome rather than assuming success.
 */
async function runSingleWatch(watchId: string): Promise<SingleWatchOutcome> {
  const startedAt = Date.now();
  try {
    const outcome = await runWatchActivity({ watchId });
    const completedAt = Date.now();
    if (outcome && outcome.success === true) {
      return { status: 'completed', output: outcome, startedAt, completedAt };
    }
    return {
      status: 'failed',
      output: outcome,
      error: (outcome && outcome.error) || 'Watch run did not report success',
      startedAt,
      completedAt,
    };
  } catch (err) {
    return {
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
      startedAt,
      completedAt: Date.now(),
    };
  }
}

export class MissionClient {
  private readonly directMissionRuns = new Set<string>();
  private readonly directMissionRunner: typeof runMissionDirect;
  private readonly recoveryLeaseOwnerId = randomUUID();
  private readonly recoveryLeaseRenewals = new Map<string, NodeJS.Timeout>();
  /**
   * Watch ids with an in-process orchestrator currently running. The scheduler polls on an interval
   * and re-offers every enabled watch each time, so without this the fallback path would start a
   * second, third, and nth loop for the same watch and the watch would run once per loop per poll.
   */
  private watchFallbacks = new Map<string, Promise<unknown>>();

  /**
   * Durable workflow primitives (TemporalClient). When Temporal is wired, watch
   * workflows are started durably and this process only runs a fallback loop if
   * Temporal genuinely cannot start the workflow. Without it the in-process
   * runner is the only option.
   */
  private readonly temporal: Pick<TemporalClient, 'start'>;

  /**
   * Missions for which mission_started has been broadcast in this process,
   * so recovery or resume does not re-announce the same milestone.
   */
  private readonly missionStartedEmitted = new Set<string>();

  constructor(
    _namespace = 'default',
    directMissionRunner: typeof runMissionDirect = runMissionDirect,
    temporal: Pick<TemporalClient, 'start'> = new TemporalClient(),
  ) {
    this.directMissionRunner = directMissionRunner;
    this.temporal = temporal;
    logger.info('Using Stage7 in-process workflow runner backed by Artifacts');
  }

  getRuntimeStatus(): {
    executionMode: 'artifacts-backed-direct';
    activeMissions: number;
    activeWatchLoops: number;
    artifactsConfigured: boolean;
  } {
    return {
      executionMode: 'artifacts-backed-direct',
      activeMissions: this.directMissionRuns.size,
      activeWatchLoops: this.watchFallbacks.size,
      artifactsConfigured: Boolean(process.env.ARTIFACTS_URL),
    };
  }

  /**
   * Persists the initial "running" state of a mission to the persistence service
   * before workflow execution begins. This ensures the mission appears in lists
   * immediately, even while the workflow is still running.
   */
  private async persistRunningState(input: WorkflowInput): Promise<void> {
    const existing = await this.getPersistedMissionControlRecord(input.missionId).catch(() => null);
    const startedAt = existing ? (existing as { startedAt?: number }).startedAt ?? Date.now() : Date.now();
    // Ensure input has all optional fields to avoid validation issues
    const normalizedInput: WorkflowInput = {
      missionId: input.missionId,
      tenantId: input.tenantId || "",
      assistantId: input.assistantId || "",
      createdBy: input.createdBy || undefined,
      prompt: input.prompt || "",
      contextChunks: input.contextChunks || [],
      metadata: input.metadata || {},
      startedAt: input.startedAt || startedAt,
      resumeFromPhaseId: input.resumeFromPhaseId || undefined,
      resumeFromTaskId: input.resumeFromTaskId || undefined,
      completedPhases: input.completedPhases || [],
      completedTasks: input.completedTasks || [],
      retryGuidance: input.retryGuidance || undefined,
      clarificationAnswers: input.clarificationAnswers || undefined,
      interactionResponse: input.interactionResponse || undefined,
    };
    await this.persistMissionState({
      missionId: normalizedInput.missionId,
      tenantId: normalizedInput.tenantId,
      assistantId: normalizedInput.assistantId,
      status: "running",
      controlState: "running",
      currentStep: 0,
      totalSteps: 1,
      startedAt,
      history: [{ step: 0, status: "running" as const, startedAt, completedAt: undefined, result: null, error: undefined }],
      input: normalizedInput,
      output: null,
      error: undefined,
      completedAt: undefined,
      createdAt: startedAt,
      updatedAt: startedAt,
    });
}

  private async persistFinalState(
    input: WorkflowInput,
    result: WorkflowResult,
    startTime: number,
  ): Promise<void> {
    const historyStatus: 'pending' | 'running' | 'completed' | 'failed' | 'canceled' | 'awaiting_review' | 'incomplete' =
      result.status === 'completed'
        ? 'completed'
        : result.status === 'failed'
          ? 'failed'
          : result.status === 'canceled'
            ? 'canceled'
          : result.status === 'awaiting_review'
            ? 'awaiting_review'
            : 'incomplete';

    const history: Array<{
      step: number;
      status: 'pending' | 'running' | 'completed' | 'failed' | 'canceled' | 'awaiting_review' | 'incomplete';
      startedAt?: number;
      completedAt?: number;
      result?: unknown;
      error?: string;
    }> = [
      {
        step: 0,
        status: historyStatus,
        startedAt: result.startedAt,
        completedAt: result.completedAt,
        ...(result.status === 'completed' ? { result: result.output } : {}),
          ...(result.status === 'failed' || result.status === 'canceled' ? { error: result.error } : {}),
      },
    ];

    const persistedInput = { ...input };
    delete persistedInput.interactionResponse;
    await this.persistMissionState({
      missionId: input.missionId,
      tenantId: input.tenantId || '',
      assistantId: input.assistantId || '',
      status: result.status,
      controlState: result.status === 'canceled' ? 'terminated' : 'running',
      currentStep: 1,
      totalSteps: 1,
      history,
      input: persistedInput,
      output: result.output,
      error: result.error,
      startedAt: result.startedAt,
      completedAt: result.completedAt,
      createdAt: startTime,
      updatedAt: Date.now(),
    });
  }

  async startMission(
    input: WorkflowInput,
    resumeCheckpoint?: MissionActivityCheckpoint,
    recoveryLeaseAlreadyClaimed = false,
    resumePausedOccurrence = false,
  ): Promise<string> {
    const rawMissionId = (input.missionId || '').replace(/^mission-+/i, '');
    if (rawMissionId !== input.missionId) {
      input.missionId = rawMissionId;
    }
    const missionId = input.missionId;
    const workflowId = `mission-${missionId}`;
    logger.info({ missionId, assistantId: input.assistantId }, 'Starting mission');
    if (input.metadata?.scheduled === true && !resumePausedOccurrence) {
      if (await this.isPersistedScheduledOccurrence(input)) {
        logger.info({ missionId: input.missionId }, 'Scheduled mission occurrence already exists; not starting a duplicate');
        return workflowId;
      }
    }

    if (this.directMissionRuns.has(input.missionId)) {
      logger.info({ missionId: input.missionId }, 'Mission already running in this process; not starting a duplicate');
      return workflowId;
    }
    this.directMissionRuns.add(input.missionId);
    let recoveryLeaseClaimed = recoveryLeaseAlreadyClaimed;

    try {
      const isMissionResume = Boolean(
        input.retryGuidance
        || input.metadata?.retriedFrom
        || input.resumeFromPhaseId
        || input.resumeFromTaskId
        || input.completedPhases?.length
        || input.completedTasks?.length
      );
      if (!resumeCheckpoint && isMissionResume) {
        resumeCheckpoint = await this.loadRetryCheckpoint(input);
      }

      if (!recoveryLeaseAlreadyClaimed) {
        const claimed = await this.claimDirectRecoveryLease(input.missionId);
        if (claimed === false) {
          logger.info({ missionId: input.missionId }, 'Another Temporal process owns the direct mission lease');
          this.directMissionRuns.delete(input.missionId);
          return workflowId;
        }
        recoveryLeaseClaimed = claimed === true;
      }
      if (recoveryLeaseClaimed) this.startRecoveryLeaseRenewal(input.missionId);

      // Claim direct execution before writing running state, so a duplicate launch
      // cannot overwrite the active owner's mission timestamps or history.
      const existingRecord = await this.getPersistedMissionControlRecord(input.missionId).catch(() => null);
      const alreadyStarted = existingRecord?.status === 'running';
      const startTime = (existingRecord as any)?.startedAt ?? input.startedAt ?? Date.now();
      if (!input.startedAt) input.startedAt = startTime;
      if (!recoveryLeaseAlreadyClaimed && !alreadyStarted) await this.persistRunningState(input);

      // Broadcast the mission-started event to connected WebSocket clients.
      if (!alreadyStarted && !this.missionStartedEmitted.has(input.missionId)) {
        await this.broadcastMissionUpdate({
                type: 'mission_started',
                missionId: input.missionId,
                workflowId,
                status: 'running',
                assistantId: input.assistantId,
                timestamp: Date.now(),
        });
        this.missionStartedEmitted.add(input.missionId);
      }

      // Resume from the persisted Artifacts checkpoint and execute in this service.
      const controlCheckpoint = () => this.awaitDirectMissionControl(input.missionId);
      this.directMissionRunner(input, resumeCheckpoint, controlCheckpoint)
        .then((output) => ({
          missionId: input.missionId,
          status: missionStatus(output),
          output,
          startedAt: startTime,
          completedAt: Date.now(),
        } satisfies WorkflowResult))
        .then(async (result) => {
          await controlCheckpoint();
          await this.persistFinalState(input, result, startTime);
          const completionType = result.status === 'awaiting_review'
            ? 'mission_needs_review'
            : result.status === 'incomplete'
              ? 'mission_incomplete'
              : 'mission_completed';
          const outputDetails = result.output && typeof result.output === 'object'
            ? (result.output as { outputs?: {
              status?: string;
              gaps?: unknown;
              reason?: unknown;
              pendingInteraction?: MissionPendingInteraction;
            } }).outputs
            : undefined;
          const incompleteGaps = Array.isArray(outputDetails?.gaps)
            ? outputDetails.gaps.filter((gap): gap is string => typeof gap === 'string' && gap.trim().length > 0)
            : [];
          const reviewGaps = [...new Set(incompleteGaps.map(reviewGapSummary).filter(Boolean))];
          await this.broadcastMissionUpdate({
            type: completionType,
            missionId: input.missionId,
            workflowId,
            status: result.status,
            ...(result.status === 'awaiting_review'
              ? {
                data: {
                  reviewStatus: outputDetails?.status || 'awaiting_review',
                  gaps: reviewGaps.slice(0, 8),
                  omittedGapCount: Math.max(0, incompleteGaps.length - reviewGaps.slice(0, 8).length),
                  ...(incompleteGaps.some((gap) => /\buncertain\b|outcome.?unknown/i.test(gap))
                    ? { outcomeUncertain: true }
                    : {}),
                  ...(typeof outputDetails?.reason === 'string'
                    ? { reason: reviewGapSummary(outputDetails.reason) }
                    : {}),
                  ...(outputDetails?.pendingInteraction?.taskTitle
                    ? { taskTitle: outputDetails.pendingInteraction.taskTitle }
                    : {}),
                  ...(outputDetails?.pendingInteraction?.permission?.toolName
                    ? { toolName: outputDetails.pendingInteraction.permission.toolName }
                    : {}),
                },
              }
              : result.status === 'incomplete'
              ? {
                data: {
                  reason: reviewGaps.length > 0
                    ? reviewGaps.join('; ')
                    : 'Produced outputs did not satisfy the mission goal',
                  ...(reviewGaps.length > 0 ? { gaps: reviewGaps } : {}),
                },
              }
              : {}),
            output: result.output,
            timestamp: result.completedAt || Date.now(),
          });
          try {
            const brainUrl = getBrainUrl();
            const artifacts = (process.env.ARTIFACTS_URL || process.env.PERSISTENCE_URL || 'http://artifacts:4200');
            // Fetch assistant and trigger distillation via Brain service
            httpRequest(`${artifacts}/api/artifacts/assistants/${encodeURIComponent(input.assistantId || '')}`, { timeoutMs: interServiceTimeoutMs() })
              .then(async (res) => {
                if (!res.ok) return;
                const assistant = await res.json();
                // Ask brain to distill and persist whatever it returns so the
                // learning survives mission completion; prompt assembly reads
                // these entries through the knowledge store.
                const distillRes = await httpRequest(`${brainUrl}/api/brain/distillation/trigger`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    assistantId: input.assistantId,
                    tenantId: input.tenantId,
                    missionId: input.missionId,
                  }),
                  timeoutMs: llmCallTimeoutMs(),
                });
                if (distillRes.ok && input.assistantId) {
                  const { heuristics } = (await distillRes.json()) as { heuristics?: unknown };
                  if (Array.isArray(heuristics) && heuristics.length) {
                    await DistillationKnowledgeStore.getInstance().persist({
                      assistantId: input.assistantId,
                      tenantId: input.tenantId,
                      missionId: input.missionId,
                      heuristics: heuristics as HeuristicEntry[],
                    });
                  }
                }
              })
              .catch(() => {});
          } catch (e) {
            // best-effort, ignore
          }
        })
        .catch(async (err: unknown) => {
          if (err instanceof MissionTerminationRequestedError) {
            const error = err.message;
            logger.info({ missionId: input.missionId }, 'Mission stopped after the current step finished safely');
            const pendingDeletion = await this.isMissionPendingDeletion(input.missionId);
            await this.persistMissionState({
              missionId: input.missionId,
              tenantId: input.tenantId || '',
              assistantId: input.assistantId || '',
              status: 'canceled',
              controlState: 'terminated',
              currentStep: 1,
              totalSteps: 1,
              history: [{
                step: 0,
                status: 'canceled' as const,
                startedAt: startTime,
                completedAt: Date.now(),
                error,
              }],
              input,
              error,
              startedAt: startTime,
              completedAt: Date.now(),
              createdAt: startTime,
              updatedAt: Date.now(),
              pendingDeletion,
            });
            await this.broadcastMissionUpdate({
              type: 'mission_canceled',
              missionId: input.missionId,
              workflowId,
              status: 'canceled',
              error,
              timestamp: Date.now(),
            });
            if (pendingDeletion) {
              // The user deleted this mission while it was running. The final
              // state is written above, so the mission can now be removed
              // together with its live feed events.
              await this.deleteMissionArtifacts(input.missionId);
            }
            return;
          }
          const error = err instanceof Error ? err.message : String(err);
          if (missionFailureEndState(err, error) === 'recoverable') {
            // A mission is only ever failed when no LLMs remain to process prompts.
            // Service hiccups, timeouts, connectivity loss and malformed agent
            // responses are recoverable: keep the mission resumable so it retries
            // on its own instead of terminating.
            logger.warn({ missionId: input.missionId, error }, 'Mission stopped on a recoverable error; leaving it resumable instead of failing it');
            await this.recordRecoverableStop(input, workflowId, error, startTime);
            return;
          }
          logger.error({ missionId: input.missionId, error }, 'Mission workflow failed');
          await this.persistMissionState({
            missionId: input.missionId,
            tenantId: input.tenantId || '',
            assistantId: input.assistantId || '',
            status: 'failed',
            controlState: 'running',
            currentStep: 0,
            totalSteps: 1,
            history: [{ step: 0, status: 'failed' as const, startedAt: startTime, completedAt: Date.now(), error }],
            input,
            error,
            startedAt: startTime,
            completedAt: Date.now(),
            createdAt: startTime,
            updatedAt: Date.now(),
          });
          await this.broadcastMissionUpdate({
            type: 'mission_failed',
            missionId: input.missionId,
            workflowId,
            status: 'failed',
            error,
            timestamp: Date.now(),
          });
        })
        .catch((finalizationError: unknown) => {
          logger.error({
            missionId: input.missionId,
            error: finalizationError instanceof Error ? finalizationError.message : String(finalizationError),
          }, 'Could not persist a terminal mission state');
        })
        .finally(async () => {
          this.stopRecoveryLeaseRenewal(input.missionId);
          if (recoveryLeaseClaimed) await this.releaseDirectRecoveryLease(input.missionId);
          this.directMissionRuns.delete(input.missionId);
        });

      return workflowId;
    } catch (error) {
      this.stopRecoveryLeaseRenewal(input.missionId);
      if (recoveryLeaseClaimed) await this.releaseDirectRecoveryLease(input.missionId);
      this.directMissionRuns.delete(input.missionId);
      throw error;
    }
  }

  /**
   * Persists a stop that is NOT a mission failure: the mission stays resumable (status
   * `incomplete`) so it can continue from its saved progress once the transient cause is
   * gone. Used for every failure except LLM exhaustion.
   */
  private async recordRecoverableStop(
    input: WorkflowInput,
    workflowId: string,
    error: string,
    startTime: number,
  ): Promise<void> {
    await this.persistMissionState({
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
    await this.broadcastMissionUpdate({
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
    const record = await this.getPersistedMissionControlRecord(missionId);
    if (!record) throw new Error(`Mission ${missionId} was not found`);
    if (record.status === 'paused' || record.controlState === 'paused') return 'paused';
    if (record.status !== 'running') {
      throw new Error(`Cannot pause mission ${missionId} while it is ${record.status || 'unknown'}`);
    }
    if (record.controlState === 'terminate_requested' || record.controlState === 'terminated') {
      throw new Error(`Cannot pause mission ${missionId} while termination is pending`);
    }
    if (record.controlState !== 'pause_requested') {
      await this.updatePersistedMissionControl(missionId, 'running', 'pause_requested');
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
    const record = await this.getPersistedMissionControlRecord(missionId);
    if (!record) throw new Error(`Mission ${missionId} was not found`);
    if (record.controlState === 'terminate_requested' || record.controlState === 'terminated') {
      throw new Error(`Cannot resume mission ${missionId} while termination is pending`);
    }
    let pendingInteraction = record.output?.outputs?.pendingInteraction;
    if (pendingInteraction?.actionReceipts) {
      pendingInteraction = {
        ...pendingInteraction,
        actionReceipts: sanitizeActionReceipts(pendingInteraction.actionReceipts) as typeof pendingInteraction.actionReceipts,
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

    if (this.directMissionRuns.has(missionId)) {
      const orchestratorActive = MissionOrchestrator.getActive(missionId);
      if (orchestratorActive) {
        if (pendingInteraction) {
          throw new MissionAwaitingInputError(pendingInteraction.question);
        }
        await this.updatePersistedMissionControl(missionId, 'running', 'running');
        return 'running';
      }
      // Orchestrator has finished (e.g. after a user interruption) but the
      // direct-run set has not been cleaned up yet; clear it so resume can proceed.
      this.directMissionRuns.delete(missionId);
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
        const parsed = parseCredentialResponse(interactionResponse, missingCredentials);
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
            const resolved = await configuredCredentialReferences(toolId, [{ key, label: labelByKey.get(key) ?? key }], {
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
            const resolved = await configuredCredentialReferences(toolId, [{ key, label: labelByKey.get(key) ?? key }], {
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
          credentials = await configuredCredentialReferences(toolId, missingCredentials, {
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
        const response = await httpRequest(
        `${toolExecutorUrl}/api/tool-executor/executions/${encodeURIComponent(credentialRequest.executionId)}/credentials`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ credentials }),
          timeoutMs: interServiceTimeoutMs(),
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
      const failed = outcomeUnknown || failedToolOutput(execution.output);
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
        actionReceipts: sanitizeActionReceipts([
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
      const response = await httpRequest(
        `${toolExecutorUrl}/api/tool-executor/mcp/permission/${encodeURIComponent(pendingInteraction.requestId)}/decide`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            decision,
            ...(continuation.permissionScope ? { scope: continuation.permissionScope } : {}),
            decidedBy: 'mission-user',
          }),
          timeoutMs: interServiceTimeoutMs(),
        },
      );
      const bodyText = await response.text();
      let decisionResult: { decision?: string; error?: string } = {};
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
        : await this.loadPersistedCheckpoint(missionId, pendingInteraction);
    const leaseClaimed = await this.claimDirectRecoveryLease(missionId);
    if (leaseClaimed === false) {
      throw new Error(`Cannot resume mission ${missionId}: another process still owns its execution lease`);
    }
    try {
      await this.updatePersistedMissionControl(missionId, 'running', 'running', resumeInput, resumedOutput);
    } catch (error) {
      if (leaseClaimed) await this.releaseDirectRecoveryLease(missionId);
      throw error;
    }
    await this.startMission(resumeInput, checkpoint, leaseClaimed === true, true);
    const responsePreview = interactionResponse
      ? interactionResponse.length > 2000
        ? `${interactionResponse.slice(0, 1997)}...`
        : interactionResponse
      : undefined;
    await this.broadcastMissionUpdate({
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
    const record = await this.getPersistedMissionControlRecord(missionId);
    if (!record) throw new Error(`Mission ${missionId} was not found`);
    if (record.status === 'canceled' || record.controlState === 'terminated') return 'canceled';
    if (record.status !== 'running' && record.status !== 'paused') return 'already_finished';
    if (record.status === 'paused' || record.controlState === 'paused') {
      await this.updatePersistedMissionControl(missionId, 'canceled', 'terminated');
      await this.broadcastMissionUpdate({
        type: 'mission_canceled',
        missionId,
        workflowId: `mission-${missionId}`,
        status: 'canceled',
        timestamp: Date.now(),
      });
      return 'canceled';
    }
    if (record.controlState !== 'terminate_requested') {
      await this.updatePersistedMissionControl(missionId, 'running', 'terminate_requested');
    }
    return 'stopping';
  }

  private async isPersistedScheduledOccurrence(input: WorkflowInput): Promise<boolean> {
    const scheduleId = input.metadata?.scheduleId;
    const scheduledFor = input.metadata?.scheduledFor;
    if (typeof scheduleId !== 'string' || typeof scheduledFor !== 'string') {
      throw new Error('Scheduled missions require scheduleId and scheduledFor metadata');
    }
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      throw new Error('Scheduled missions require ARTIFACTS_URL for durable idempotency');
    }
    const response = await this.fetchArtifactsWithRetry(
      `${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(input.missionId)}`,
    );
    if (response.status === 404) return false;
    if (!response.ok) {
      throw new Error(`Could not check scheduled mission idempotency (${response.status})`);
    }
    const existing = await response.json() as {
      missionId?: unknown;
      input?: { metadata?: Record<string, unknown> };
    };
    return existing.missionId === input.missionId
      && existing.input?.metadata?.scheduled === true
      && existing.input.metadata.scheduleId === scheduleId
      && existing.input.metadata.scheduledFor === scheduledFor;
  }

  private async claimDirectRecoveryLease(missionId: string): Promise<boolean | null> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      logger.warn({ missionId }, 'ARTIFACTS_URL is not set; direct mission recovery is process-local only');
      return null;
    }

    const result = await this.updateDirectRecoveryLease(persistenceUrl, missionId, 'claim');
    if (typeof result.claimed !== 'boolean') {
      throw new Error('Artifacts returned an invalid direct mission lease claim response');
    }
    return result.claimed;
  }

  private startRecoveryLeaseRenewal(missionId: string): void {
    this.stopRecoveryLeaseRenewal(missionId);
    const timer = setInterval(() => {
      const persistenceUrl = process.env.ARTIFACTS_URL;
      if (!persistenceUrl) return;
      void this.updateDirectRecoveryLease(persistenceUrl, missionId, 'renew').then((result) => {
        if (result.renewed !== true) {
          logger.error({ missionId }, 'Direct mission recovery lease was lost');
          this.stopRecoveryLeaseRenewal(missionId);
        }
      }).catch((error: unknown) => {
        logger.error({
          missionId,
          error: error instanceof Error ? error.message : String(error),
        }, 'Failed to renew direct mission recovery lease');
      });
    }, DIRECT_RECOVERY_LEASE_RENEWAL_MS);
    timer.unref();
    this.recoveryLeaseRenewals.set(missionId, timer);
  }

  private stopRecoveryLeaseRenewal(missionId: string): void {
    const timer = this.recoveryLeaseRenewals.get(missionId);
    if (timer) clearInterval(timer);
    this.recoveryLeaseRenewals.delete(missionId);
  }

  private async releaseDirectRecoveryLease(missionId: string): Promise<void> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) return;
    try {
      const result = await this.updateDirectRecoveryLease(persistenceUrl, missionId, 'release');
      if (result.released !== true) {
        logger.warn({ missionId }, 'Direct mission recovery lease was not released by its owner');
      }
    } catch (error) {
      logger.error({
        missionId,
        error: error instanceof Error ? error.message : String(error),
      }, 'Failed to release direct mission recovery lease; it will expire');
    }
  }

  private async updateDirectRecoveryLease(
    persistenceUrl: string,
    missionId: string,
    action: 'claim' | 'renew' | 'release',
  ): Promise<Record<string, unknown>> {
    const response = await this.fetchArtifactsWithRetry(
      `${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}/recovery-lease`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          ownerId: this.recoveryLeaseOwnerId,
          ...(action === 'release' ? {} : { leaseDurationMs: DIRECT_RECOVERY_LEASE_DURATION_MS }),
        }),
      },
    );
    if (!response.ok) {
      throw new Error(`Artifacts rejected direct mission lease ${action} (${response.status})`);
    }
    const result = await response.json();
    if (!result || typeof result !== 'object') {
      throw new Error('Artifacts returned an invalid direct mission lease response');
    }
    return result as Record<string, unknown>;
  }

  async recoverInFlightMissions(): Promise<number> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      throw new Error('Cannot recover in-flight missions: ARTIFACTS_URL is not configured');
    }

    const response = await this.fetchArtifactsWithRetry(`${persistenceUrl}/api/artifacts/missions`);
    if (!response.ok) {
      throw new Error(`Cannot list persisted missions for recovery (${response.status})`);
    }
    const result = await response.json() as { missions?: unknown };
    if (!Array.isArray(result.missions)) {
      throw new Error('Artifacts returned an invalid mission list during recovery');
    }

    let recovered = 0;
    for (const value of result.missions) {
      if (!value || typeof value !== 'object') continue;
      const mission = value as { missionId?: unknown; status?: unknown; input?: unknown };
      if (mission.status !== 'running') continue;
      if (typeof mission.missionId === 'string' && this.directMissionRuns.has(mission.missionId)) continue;
      const controlState = (mission as { controlState?: unknown }).controlState;
      if (
        (controlState === 'pause_requested' || controlState === 'terminate_requested')
        && typeof mission.missionId === 'string'
      ) {
        let leaseClaimed = false;
        try {
          leaseClaimed = await this.claimDirectRecoveryLease(mission.missionId) === true;
          if (!leaseClaimed) {
            logger.info(
              { missionId: mission.missionId },
              'Skipping mission control recovery; another process owns the mission lease',
            );
            continue;
          }
          const terminating = controlState === 'terminate_requested';
          const status = terminating ? 'canceled' : 'paused';
          await this.updatePersistedMissionControl(
            mission.missionId,
            status,
            terminating ? 'terminated' : 'paused',
          );
          await this.broadcastMissionUpdate({
            type: terminating ? 'mission_canceled' : 'mission_paused',
            missionId: mission.missionId,
            workflowId: `mission-${mission.missionId}`,
            status,
            timestamp: Date.now(),
          });
          if (terminating && await this.isMissionPendingDeletion(mission.missionId)) {
            // The mission was deleted by the user before the process restarted.
            // It is finalized now, so its artifacts and live feed events go too.
            await this.deleteMissionArtifacts(mission.missionId);
          }
          recovered++;
        } catch (error) {
          logger.error({
            missionId: mission.missionId,
            error: error instanceof Error ? error.message : String(error),
          }, 'Could not recover mission control state');
        } finally {
          if (leaseClaimed) await this.releaseDirectRecoveryLease(mission.missionId);
        }
        continue;
      }
      if (controlState === 'paused') {
        continue;
      }

      try {
        const input = mission.input as WorkflowInput | undefined;
        if (
          !input
          || typeof input !== 'object'
          || typeof input.missionId !== 'string'
          || input.missionId !== mission.missionId
          || typeof input.prompt !== 'string'
        ) {
          throw new Error('Persisted mission does not contain a valid workflow input');
        }

        const checkpoint = await this.loadPersistedCheckpoint(input.missionId);
        const claimed = await this.claimDirectRecoveryLease(input.missionId);
        if (!claimed) {
          logger.info({ missionId: input.missionId }, 'Skipping mission recovery; another process owns its lease');
          continue;
        }

        const persistedOutput = (mission as { output?: unknown }).output as
          | { outputs?: { phases?: Array<{ status?: string }> } }
          | undefined;
        const phases = persistedOutput?.outputs?.phases;
        if (phases && phases.length > 0 && phases.every((p) => p.status === 'completed')) {
          logger.info({ missionId: input.missionId }, 'Skipping mission recovery; all phases already completed');
          continue;
        }

        await this.startMission(input, checkpoint, claimed);
        recovered++;
      } catch (error) {
        logger.error({
          missionId: mission.missionId,
          error: error instanceof Error ? error.message : String(error),
        }, 'Could not recover persisted in-flight mission');
      }
    }

    logger.info({ recovered }, 'In-flight mission recovery scan completed');
    return recovered;
  }

  private async loadRetryCheckpoint(input: WorkflowInput): Promise<MissionActivityCheckpoint> {
    const plan = await this.loadPersistedPlan(input.missionId);
    if (!plan) {
      // The mission failed before a plan was ever persisted, so there is no
      // completed work to resume and no side effect to replay. The mission
      // restarts from its original prompt and plans again. Failing here would
      // leave every planning-stage failure permanently unretryable.
      logger.warn({ missionId: input.missionId }, 'No persisted plan for mission retry; restarting from the original prompt');
      return {
        version: 1,
        completedTasks: [],
        completedPhases: [],
      };
    }
    return {
      version: 1,
      plan,
      completedTasks: input.completedTasks || [],
      completedPhases: input.completedPhases || [],
    };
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
        const response = await httpRequest(url, { ...init, timeoutMs: interServiceTimeoutMs() });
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

  async startWatch(watchId: string): Promise<string> {
    const workflowId = `watch-${watchId}`
    logger.info({ watchId }, 'Starting watch workflow');

    if (await this.startDurableWatchWorkflow('WatchWorkflow', workflowId, watchId)) return workflowId;

    (async () => {
      const startTime = Date.now()
      try {
        const result = await runSingleWatch(watchId)
        await this.persistFinalState({ missionId: `watch-${watchId}`, tenantId: '', assistantId: '', prompt: '', contextChunks: [], metadata: {} } as any, { status: result.status as any, output: result.output, error: result.error, startedAt: startTime, completedAt: Date.now() } as any, startTime)
        await this.broadcastMissionUpdate({ type: 'watch_completed', missionId: `watch-${watchId}`, workflowId, status: result.status, output: result.output, timestamp: Date.now() })
      } catch (err: any) {
        logger.error({ err: err.message }, 'Watch workflow failed in fallback')
      }
    })()

    return workflowId
  }

  async startWatchOrchestrator(watchId: string): Promise<string> {
    const workflowId = `watch-orch-${watchId}`;
    // Debug, not info: this runs on every scheduler poll, and a line that reads like "started" on
    // each poll is exactly what made the duplicate-loop defect hard to spot in the logs.
    logger.debug({ watchId }, 'Watch orchestrator poll');

    // A watch that is already running durably is the steady state of a scheduler poll. Starting an
    // in-process loop as well would add a second runner for the same watch.
    if (await this.startDurableWatchWorkflow('WatchOrchestratorWorkflow', workflowId, watchId)) return workflowId;

    this.startWatchFallback(watchId, async () =>
      runWatchLoop(watchId, {
        fetchWatch: (id) => fetchWatchActivity({ watchId: id }),
        runWatch: (id) => runWatchActivity({ watchId: id }),
        sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      }),
    );

    return workflowId;
  }

  /**
   * Starts the durable watch workflow. Returns true when Temporal owns the run,
   * including the case where that workflow id is already running. Returns false
   * when no durable client is configured or the start failed for another reason,
   * which is the signal to use the in-process fallback.
   */
  private async startDurableWatchWorkflow(
    workflowType: string,
    workflowId: string,
    watchId: string,
  ): Promise<boolean> {
    try {
      const started = await this.temporal.start(workflowType, {
        workflowId,
        args: [watchId],
        taskQueue: process.env.TEMPORAL_TASK_QUEUE || 'stage7-watch',
      });
      if (started === null) return false;
      logger.info({ watchId, workflowId }, 'Watch workflow started durably');
      return true;
    } catch (error) {
      if (isWorkflowAlreadyStartedError(error)) {
        logger.debug({ watchId, workflowId }, 'Watch workflow already running durably');
        return true;
      }
      logger.warn(
        { watchId, workflowId, err: error instanceof Error ? error.message : String(error) },
        'Watch workflow could not be started durably; using the in-process fallback',
      );
      return false;
    }
  }

  /**
   * Run a watch loop in this process, at most once per watch at a time.
   *
   * Deliberately fire-and-forget: the caller is the scheduler poll, which must not block on a loop
   * that sleeps for a whole cadence. The promise is retained so a later poll for the same watch is
   * a no-op rather than a duplicate.
   */
  private startWatchFallback(watchId: string, loop: () => Promise<unknown>): void {
    if (this.watchFallbacks.has(watchId)) {
      logger.info({ watchId }, 'Watch orchestrator fallback already running; not starting another');
      return;
    }
    const running = loop()
      .then((result) => {
        logger.info({ watchId, result }, 'Watch orchestrator fallback finished');
        return result;
      })
      .catch((err) => {
        logger.error({ watchId, err: (err as Error).message }, 'Watch orchestrator failed in fallback');
        throw err;
      })
      .finally(() => {
        // Only clear if this is still the current loop; a replacement may already own the slot.
        if (this.watchFallbacks.get(watchId) === running) this.watchFallbacks.delete(watchId);
      });
    this.watchFallbacks.set(watchId, running);
  }

  async getMissionResult(workflowId: string): Promise<WorkflowResult | null> {
    const missionKey = workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;
    try {
      const persistenceUrl = process.env.ARTIFACTS_URL;
      if (persistenceUrl) {
        const response = await httpRequest(`${persistenceUrl}/api/artifacts/missions/${missionKey}`, { timeoutMs: interServiceTimeoutMs() });
        if (response.ok) {
          const data: any = await response.json();
          return {
            missionId: data.missionId || missionKey,
            status: visibleMissionStatus(data),
            output: data.output,
            error: data.error,
            startedAt: data.startedAt ? new Date(data.startedAt).getTime() : Date.now(),
            completedAt: data.completedAt ? new Date(data.completedAt).getTime() : undefined,
            input: data.input,
          } as WorkflowResult;
        }
      }
    } catch (error: any) {
      logger.warn({ err: error.message }, 'Failed to get mission result from persistence');
    }

    return null;
  }

  async listMissions(): Promise<Array<{ workflowId: string; status: string; missionId: string; prompt?: string; assistantId?: string; tenantId?: string; createdBy?: string; startedAt?: string; completedAt?: string }>> {
    const results: Array<{ workflowId: string; status: string; missionId: string; prompt?: string; assistantId?: string; tenantId?: string; createdBy?: string; startedAt?: string; completedAt?: string }> = [];

    try {
      const persistenceUrl = process.env.ARTIFACTS_URL;
      if (persistenceUrl) {
        const response = await httpRequest(`${persistenceUrl}/api/artifacts/missions`, { timeoutMs: interServiceTimeoutMs() });
        if (response.ok) {
          const data: any = await response.json();
          const docs = data.missions || [];
          for (const doc of docs) {
            const missionId = doc.missionId || doc.id || '';
            const workflowId = `mission-${missionId}`;
            const status = visibleMissionStatus(doc);
            results.push({
              workflowId,
              status,
              missionId,
              prompt: doc.input?.prompt,
              assistantId: doc.assistantId,
              ...(typeof doc.tenantId === 'string' ? { tenantId: doc.tenantId } : {}),
              ...(typeof doc.createdBy === 'string' ? { createdBy: doc.createdBy } : {}),
              startedAt: doc.startedAt,
              completedAt: doc.completedAt,
            });
          }
        }
      }
    } catch (error: any) {
      logger.warn({ err: error.message }, 'Failed to list missions from persistence');
    }

    return results;
  }

  private async getPersistedMissionControlRecord(missionId: string): Promise<PersistedMissionControlRecord | null> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      throw new Error('Mission controls require ARTIFACTS_URL');
    }
    const response = await httpRequest(`${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}`, { timeoutMs: interServiceTimeoutMs() });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`Could not load mission control state (${response.status})`);
    }
    const record = await response.json() as unknown;
    if (!record || typeof record !== 'object') {
      throw new Error('Artifacts returned an invalid mission control record');
    }
    return record as PersistedMissionControlRecord;
  }

  private async updatePersistedMissionControl(
    missionId: string,
    status: string,
    controlState: NonNullable<PersistedMissionControlRecord['controlState']>,
    input?: WorkflowInput,
    output?: PersistedMissionControlRecord['output'],
  ): Promise<void> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      throw new Error('Mission controls require ARTIFACTS_URL');
    }
    const response = await httpRequest(`${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status,
        controlState,
        ...(input ? { input } : {}),
        ...(output ? { output } : {}),
        updatedAt: Date.now(),
      }),
      timeoutMs: interServiceTimeoutMs(),
    });
    if (!response.ok) {
      const details = (await response.text()).slice(0, 500);
      throw new Error(`Could not update mission control state (${response.status}): ${details}`);
    }
  }

  private async awaitDirectMissionControl(missionId: string): Promise<void> {
    if (!process.env.ARTIFACTS_URL) return;
    let record = await this.getPersistedMissionControlRecord(missionId);
    if (!record) throw new Error(`Mission ${missionId} disappeared during execution`);

    if (
      record.status === 'canceled'
      || record.controlState === 'terminate_requested'
      || record.controlState === 'terminated'
    ) {
      throw new MissionTerminationRequestedError();
    }
    if (record.controlState !== 'pause_requested' && record.controlState !== 'paused' && record.status !== 'paused') {
      return;
    }

    if (record.status !== 'paused' || record.controlState !== 'paused') {
      await this.updatePersistedMissionControl(missionId, 'paused', 'paused');
      await this.broadcastMissionUpdate({
        type: 'mission_paused',
        missionId,
        workflowId: `mission-${missionId}`,
        status: 'paused',
        timestamp: Date.now(),
      });
    }

    while (true) {
      await new Promise((resolve) => setTimeout(resolve, DIRECT_MISSION_CONTROL_POLL_MS));
      record = await this.getPersistedMissionControlRecord(missionId);
      if (!record) throw new Error(`Mission ${missionId} disappeared while paused`);
      if (
        record.status === 'canceled'
        || record.controlState === 'terminate_requested'
        || record.controlState === 'terminated'
      ) {
        throw new MissionTerminationRequestedError();
      }
      if (record.status === 'running' && record.controlState === 'running') break;
    }

    await this.broadcastMissionUpdate({
      type: 'mission_resumed',
      missionId,
      workflowId: `mission-${missionId}`,
      status: 'running',
      timestamp: Date.now(),
    });
  }

  /**
   * Deletes a mission and everything persisted for it, including the live feed
   * events recorded in the artifacts service.
   *
   * A mission that is still running owns its own persisted state until it
   * winds down, and the runner writes that state again when it finalizes. The
   * deletion is therefore recorded on the mission and applied by the runner
   * once it is done, so the mission is not resurrected by that final write.
   */
  async deleteMission(workflowId: string): Promise<'deleted' | 'stopping'> {
    const missionId = missionIdFromWorkflowId(workflowId);

    const record = await this.getPersistedMissionControlRecord(missionId).catch(() => null);
    // Only a mission that is running or paused still has a runner attached to
    // it. Every other status is a mission the runner has already finalized.
    const runnerOwnsMission = !!record && (
      record.status === 'running' || record.status === 'paused'
    );

    const status = await this.terminateMission(workflowId);

    if (runnerOwnsMission) {
      await this.markPersistedMissionForDeletion(missionId);
      return 'stopping';
    }

    await this.deleteMissionArtifacts(missionId);
    return status === 'stopping' ? 'stopping' : 'deleted';
  }

  /**
   * Records that the user deleted a mission that is still winding down.
   */
  private async markPersistedMissionForDeletion(missionId: string): Promise<void> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) return;
    try {
      const response = await httpRequest(`${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pendingDeletion: true, updatedAt: Date.now() }),
        timeoutMs: interServiceTimeoutMs(),
      });
      if (!response.ok) {
        const details = (await response.text()).slice(0, 500);
        logger.warn({ missionId, status: response.status, details }, 'Failed to mark mission for deletion');
      }
    } catch (err) {
      logger.warn({ err: (err as Error).message, missionId }, 'Failed to mark mission for deletion');
    }
  }

  /**
   * Removes the persisted artifacts of a mission, including the live feed
   * events stored for it.
   */
  private async deleteMissionArtifacts(missionId: string): Promise<void> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) return;
    try {
      const response = await httpRequest(`${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}`, {
        method: 'DELETE',
        timeoutMs: interServiceTimeoutMs(),
      });
      if (!response.ok && response.status !== 404) {
        const details = (await response.text()).slice(0, 500);
        logger.warn({ missionId, status: response.status, details }, 'Failed to delete mission artifacts');
      }
    } catch (err) {
      logger.warn({ err: (err as Error).message, missionId }, 'Failed to delete mission artifacts');
    }
  }

  /**
   * True when the user deleted this mission while it was still running. The
   * runner applies the deletion once it has written its final state.
   */
  private async isMissionPendingDeletion(missionId: string): Promise<boolean> {
    try {
      const record = await this.getPersistedMissionControlRecord(missionId);
      return record?.pendingDeletion === true;
    } catch (err) {
      logger.warn({ err: (err as Error).message, missionId }, 'Failed to read mission deletion flag');
      return false;
    }
  }

  async appendMissionEvent(missionId: string, event: { type: string; timestamp?: number; data?: Record<string, unknown>; [key: string]: unknown }): Promise<any> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      logger.warn('ARTIFACTS_URL not set, skipping event append');
      return;
    }
    try {
      const response = await httpRequest(`${persistenceUrl}/api/artifacts/missions/${missionId}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...event,
          missionId,
          timestamp: event.timestamp || Date.now(),
          data: event.data || {},
        }),
        timeoutMs: interServiceTimeoutMs(),
      });
      if (response.ok) {
        try { return await response.json(); } catch { return null; }
      }
      return null;
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'Failed to append mission event');
      return null;
    }
  }

  /**
   * Broadcasts a mission event to WebSocket clients subscribed to the mission via the gateway.
   */
  async broadcastMissionUpdate(event: Record<string, unknown>, options?: { requirePersistence?: boolean }): Promise<void> {
    // Persist event to artifacts service
    const missionId = event.missionId as string | undefined;
    if (missionId) {
      // The mission output is persisted as the mission state, so it is not
      // repeated in the event. Everything else, including the failure reason,
      // is persisted so a reloaded mission still explains what happened.
      const { output: _output, ...rest } = event;
      const persisted: any = await this.appendMissionEvent(missionId, {
        ...rest,
        type: event.type as string,
        timestamp: (event.timestamp as number) || Date.now(),
        data: (event.data as Record<string, unknown>) || {},
      });
      if (options?.requirePersistence && !persisted) {
        throw new Error('Could not persist the mission message in Artifacts');
      }
      if (persisted && persisted.id) {
        event = { ...persisted, ...(event.output !== undefined ? { output: event.output } : {}) };
      }
      else if (options?.requirePersistence) {
        throw new Error('Cannot persist a mission message without a mission ID');
      }
    }

    // Broadcast to WebSocket clients via gateway
    const gatewayUrl = process.env.GATEWAY_URL;
    if (!gatewayUrl) {
      logger.debug('GATEWAY_URL not set, skipping broadcast');
      return;
    }

    let endpoint = `${gatewayUrl}/api/gateway/broadcast`;

    if (missionId) {
      endpoint = `${gatewayUrl}/api/gateway/broadcast/mission/${missionId}`;
    } else {
      logger.warn({ event: event.type }, 'Missing missionId in event, falling back to general broadcast');
    }

    try {
      await httpRequest(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
        timeoutMs: interServiceTimeoutMs(),
      });
      logger.debug({ event: event.type, missionId }, 'Broadcast mission event');
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'Failed to broadcast mission event');
    }
  }

  /**
   * Persists a mission state to the persistence service.
   * Uses POST (upsert) — the persistence store replaces existing state by missionId.
   */
  private async persistMissionState(state: {
    missionId: string;
    tenantId: string;
    assistantId: string;
    status: string;
    controlState?: PersistedMissionControlRecord['controlState'];
    pendingDeletion?: boolean;
    currentStep: number;
    totalSteps: number;
    history: Array<{
      step: number;
       status: 'pending' | 'running' | 'completed' | 'failed' | 'canceled' | 'awaiting_review' | 'incomplete';
      startedAt?: number;
      completedAt?: number;
      result?: unknown;
      error?: string;
    }>;
    input: WorkflowInput;
    output?: unknown;
    error?: string;
    startedAt: number;
    completedAt?: number;
    createdAt?: number;
    updatedAt?: number;
  }): Promise<void> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      logger.warn('ARTIFACTS_URL not set, skipping state persistence');
      return;
    }

    const response = await httpRequest(`${persistenceUrl}/api/artifacts/missions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        missionId: state.missionId,
        tenantId: state.tenantId || '',
        assistantId: state.assistantId || '',
        // The creator rides on the persisted record so scoped reads can filter
        // by owner (multi-tenancy); undefined for a service-dispatched mission.
        ...(state.input && typeof state.input === 'object' && (state.input as { createdBy?: unknown }).createdBy
          ? { createdBy: (state.input as { createdBy: unknown }).createdBy }
          : {}),
        status: state.status,
        controlState: state.controlState,
        pendingDeletion: state.pendingDeletion,
        currentStep: state.currentStep,
        totalSteps: state.totalSteps,
        history: state.history,
        input: state.input,
        output: state.output,
        error: state.error,
        startedAt: state.startedAt,
        completedAt: state.completedAt,
        createdAt: state.createdAt,
        updatedAt: state.updatedAt,
      }),
      timeoutMs: interServiceTimeoutMs(),
    });
    if (!response.ok) {
      const details = (await response.text()).slice(0, 500);
      throw new Error(`Could not persist mission state (${response.status}): ${details}`);
    }
    logger.debug({ missionId: state.missionId, status: state.status }, 'Mission state persisted');
  }

  /**
   * Classifies a user message in the context of a pending interaction.
   * Returns how the message should be handled: ANSWER (direct answer to pending question),
   * FEEDBACK (correction/feedback requiring re-plan), or UNCLEAR (needs clarification).
   */
  async classifyUserMessageForPendingInteraction(
    missionId: string,
    userMessage: string,
    pendingInteraction: MissionPendingInteraction,
  ): Promise<'ANSWER' | 'FEEDBACK' | 'UNCLEAR'> {
    if (!pendingInteraction.question) return 'UNCLEAR';

    const brainUrl = getBrainUrl();
    // Attribute the brain call to the mission's creator so the spend lands on
    // their ledger; with no persisted creator it falls to Brain's system bucket.
    const record = await this.getPersistedMissionControlRecord(missionId).catch(() => null);
    const createdBy = record?.input?.createdBy;
    try {
      const response = await httpRequest(`${brainUrl}/api/brain/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(createdBy ? { userId: createdBy } : {}),
          prompt: `The mission is waiting for a user response to this question: "${pendingInteraction.question}"

The user replied: "${userMessage}"

Classify the user's reply:
- ANSWER: The user directly provides the requested information (e.g., password, credential, specific value, yes/no to a direct question)
- FEEDBACK: The user provides correction, feedback, or a different approach (e.g., "that's wrong", "use a different method", "you don't need that", "actually do X instead")
- UNCLEAR: The user asks a question, gives an ambiguous response, or the intent cannot be determined

Respond with ONLY a JSON object: {"classification": "ANSWER|FEEDBACK|UNCLEAR", "reasoning": "..."}`,
          schema: {
            type: 'object',
            properties: {
              classification: { type: 'string', enum: ['ANSWER', 'FEEDBACK', 'UNCLEAR'] },
              reasoning: { type: 'string' }
            },
            required: ['classification', 'reasoning']
          },
          temperature: 0.1,
          maxTokens: 200,
        }),
        timeoutMs: llmCallTimeoutMs(),
      });

      if (!response.ok) {
        logger.warn({ missionId, status: response.status }, 'Brain classification failed, defaulting to FEEDBACK');
        return 'FEEDBACK';
      }

      const result = await response.json() as { output?: { classification?: string }; classification?: string };
      const classification = result.output?.classification || result.classification;
      return (classification === 'ANSWER' || classification === 'FEEDBACK' || classification === 'UNCLEAR') ? classification : 'FEEDBACK';
    } catch (err) {
      logger.warn({ missionId, err: err instanceof Error ? err.message : String(err) }, 'Error classifying user message, defaulting to FEEDBACK');
      return 'FEEDBACK';
    }
  }
}


// Phase 4: post-task distillation hook (best-effort)
