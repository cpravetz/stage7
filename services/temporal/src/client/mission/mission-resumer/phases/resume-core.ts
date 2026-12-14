import {
  WorkflowInput,
  MissionPendingInteraction,
  MissionActivityCheckpoint,
} from '../../../../types/workflow';
import { PersistedMissionControlRecord } from '../../MissionPersistence';
import { MissionAwaitingInputError } from '../../../MissionClient';
import { Stage7Error } from '@stage7/shared';
import { MissionStarter } from '../../MissionStarter';
import { MissionEventBroadcaster } from '../../MissionStarter';
import { MissionPersistence } from '../../MissionPersistence';
import { RecoveryLeaseManager } from '../../RecoveryLeaseManager';
import { ParseCredentialResponseFn, SanitizeActionReceiptsFn, FailedToolOutputFn, ConfiguredCredentialReferencesFn } from '../../MissionResumer';

export interface ResumeCoreDeps {
  missionPersistence: MissionPersistence;
  recoveryLeaseManager: RecoveryLeaseManager;
  missionStarter: MissionStarter;
  eventBroadcaster: MissionEventBroadcaster;
  httpRequest: typeof import('@stage7/shared').httpRequest;
  interServiceTimeoutMs: typeof import('@stage7/shared').interServiceTimeoutMs;
  parseCredentialResponse: ParseCredentialResponseFn;
  sanitizeActionReceipts: SanitizeActionReceiptsFn;
  failedToolOutput: FailedToolOutputFn;
  configuredCredentialReferences: ConfiguredCredentialReferencesFn;
  hasDirectMissionRun?: (missionId: string) => boolean;
  clearDirectMissionRun?: (missionId: string) => void;
  getActiveOrchestrator?: (missionId: string) => unknown;
  loadPersistedCheckpoint?: (missionId: string, pendingInteraction?: MissionPendingInteraction) => Promise<MissionActivityCheckpoint | undefined>;
}

interface CredentialRequest {
  toolId: string;
  toolName: string;
  executionId: string;
  missingCredentials: Array<{ key: string; label: string }>;
}

export function createResumeCore(deps: ResumeCoreDeps) {
  const {
    missionPersistence,
    recoveryLeaseManager,
    missionStarter,
    eventBroadcaster,
    httpRequest,
    interServiceTimeoutMs,
    parseCredentialResponse,
    sanitizeActionReceipts,
    failedToolOutput,
    configuredCredentialReferences,
    hasDirectMissionRun,
    clearDirectMissionRun,
    getActiveOrchestrator,
    loadPersistedCheckpoint,
  } = deps;

  async function isDirectMissionRun(missionId: string): Promise<boolean> {
    if (hasDirectMissionRun) return hasDirectMissionRun(missionId);
    const starter = missionStarter as MissionStarter & {
      hasDirectMissionRun?: (missionId: string) => boolean;
    };
    return typeof starter.hasDirectMissionRun === 'function'
      ? starter.hasDirectMissionRun(missionId)
      : false;
  }

  async function clearDirectMissionRunEntry(missionId: string): Promise<void> {
    if (clearDirectMissionRun) {
      clearDirectMissionRun(missionId);
      return;
    }
    const starter = missionStarter as MissionStarter & {
      clearDirectMissionRun?: (missionId: string) => void;
    };
    if (typeof starter.clearDirectMissionRun === 'function') {
      starter.clearDirectMissionRun(missionId);
    }
  }

  async function handleCredentialRequest(
    pendingInteraction: MissionPendingInteraction,
    interactionResponse: string | undefined,
    continuation: {
      useConfiguredCredentials?: boolean;
      continueWithMessage?: boolean;
      headers?: Record<string, string>;
    },
    _record: PersistedMissionControlRecord,
  ): Promise<{ pendingInteraction: MissionPendingInteraction; interactionResponse: string }> {
    const credentialRequest = pendingInteraction.credentialRequest!;
    const { toolId, toolName, executionId, missingCredentials } = credentialRequest;
    const labelByKey = new Map<string, string>(missingCredentials.map(({ key, label }) => [key, label]));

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
          const secretName = supplied.slice('secret:'.length);
          const resolved = await configuredCredentialReferences(toolId, [{ key, label: labelByKey.get(key) ?? key }], {
            candidateNames: { [key]: [secretName] },
            tool: { id: toolId, name: toolName },
            headers: continuation.headers,
          });
          values[key] = resolved[key];
        } else {
          values[key] = supplied;
        }
      }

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
        const cause = execution?.error || `Credential submission failed (${response.status})`;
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
      if (error instanceof Stage7Error) throw error;
      throw new Stage7Error(
        `Credential submission failed for tool "${credentialRequest.toolName}": ${error instanceof Error ? error.message : String(error)}`,
        502,
        { executionId: credentialRequest.executionId },
      );
    }

    if (execution) {
      const actionReceipt = (pendingInteraction.actionReceipts || []).find(
        (receipt: { toolId: string; outcome: string }) => receipt.toolId === credentialRequest.toolId && receipt.outcome === 'question_asked',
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
        ...(execution.classified ? { classified: execution.classified } : {}),
        ...(actionKey ? { actionKey } : {}),
      };
      pendingInteraction = {
        ...pendingInteraction,
        actionReceipts: sanitizeActionReceipts([
          ...(pendingInteraction.actionReceipts || []).filter(
            (receipt: { toolId: string; outcome: string }) => !(receipt.toolId === credentialRequest.toolId && receipt.outcome === 'question_asked'),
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

    return { pendingInteraction, interactionResponse: interactionResponse! };
  }

  async function handleMcpPermission(
    pendingInteraction: MissionPendingInteraction,
    continuation: {
      permissionDecision?: 'granted' | 'denied';
      permissionScope?: string;
    },
  ): Promise<string> {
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
    return decision === 'granted'
      ? `The user granted permission for MCP tool "${pendingInteraction.permission?.toolName || 'the requested tool'}". Continue the task.`
      : `The user denied permission for MCP tool "${pendingInteraction.permission?.toolName || 'the requested tool'}". Do not use it; report the blocker or continue safely without it.`;
  }

  async function resumeMission(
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
    const record: PersistedMissionControlRecord | null = await missionPersistence.getPersistedMissionControlRecord(missionId);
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

    if (await isDirectMissionRun(missionId)) {
      const orchestratorActive = getActiveOrchestrator
        ? getActiveOrchestrator(missionId)
        : (await import('../../../../planner/MissionOrchestrator')).MissionOrchestrator.getActive(missionId);
      if (orchestratorActive) {
        if (pendingInteraction) {
          throw new MissionAwaitingInputError(pendingInteraction.question);
        }
        await missionPersistence.updatePersistedMissionControl(missionId, 'running', 'running');
        return 'running';
      }
      await clearDirectMissionRunEntry(missionId);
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
      interactionResponse = 'The user supplied the requested service or configuration outside the mission. Retry the blocked work and verify the result.';
    }
    if (
      pendingInteraction?.kind === 'user_input'
      && pendingInteraction.credentialRequest
      && !continuation.continueWithMessage
      && (interactionResponse || continuation.useConfiguredCredentials)
    ) {
      const result = await handleCredentialRequest(pendingInteraction, interactionResponse, continuation, record);
      pendingInteraction = result.pendingInteraction;
      interactionResponse = result.interactionResponse;
    } else if (pendingInteraction?.kind === 'mcp_permission') {
      interactionResponse = await handleMcpPermission(pendingInteraction, continuation);
    }

    const userMessage = hasUserMessage ? interactionResponse : undefined;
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
        : loadPersistedCheckpoint
          ? await loadPersistedCheckpoint(missionId, pendingInteraction)
          : undefined;
    const leaseClaimed = await recoveryLeaseManager.claimDirectRecoveryLease(missionId);
    if (leaseClaimed === false) {
      throw new Error(`Cannot resume mission ${missionId}: another process still owns its execution lease`);
    }
    try {
      await missionPersistence.updatePersistedMissionControl(missionId, 'running', 'running', resumeInput, resumedOutput);
    } catch (error) {
      if (leaseClaimed) await recoveryLeaseManager.releaseDirectRecoveryLease(missionId);
      throw error;
    }
    await missionStarter.startMission(resumeInput, checkpoint, leaseClaimed === true, true);
    await eventBroadcaster.broadcastMissionUpdate({
      type: 'mission_resumed',
      missionId,
      workflowId: `mission-${missionId}`,
      status: 'running',
      timestamp: Date.now(),
    });
    return 'resuming';
  }

  return { resumeMission };
}
