import {
  MissionCredentialRequest,
  MissionPendingInteraction,
} from '../../../../types/workflow';
import { PersistedMissionControlRecord } from '../../MissionPersistence';
import { Stage7Error } from '@stage7/shared';
import type { SanitizeActionReceiptsFn } from '../helpers/receipt-sanitization';
import type { FailedToolOutputFn } from '../helpers/tool-output';
import type { ResolveCredentialsFn } from './credential-resolution';

export interface CredentialSubmissionDeps {
  httpRequest: typeof import('@stage7/shared').httpRequest;
  interServiceTimeoutMs: typeof import('@stage7/shared').interServiceTimeoutMs;
  sanitizeActionReceipts: SanitizeActionReceiptsFn;
  failedToolOutput: FailedToolOutputFn;
  resolveCredentials: ResolveCredentialsFn;
}

export interface CredentialExecution {
  status?: string;
  toolId?: string;
  output?: unknown;
  error?: string;
  outcomeKnown?: boolean;
  reconciliation?: { outcomeKnown?: boolean };
  classified?: { category?: string; owner?: string; remediation?: string };
  request?: { missingCredentials?: Array<{ label?: string; key?: string }> };
  details?: { code?: string };
}

export type HandleCredentialRequestFn = (
  pendingInteraction: MissionPendingInteraction,
  interactionResponse: string | undefined,
  continuation: {
    useConfiguredCredentials?: boolean;
    continueWithMessage?: boolean;
    headers?: Record<string, string>;
  },
  record: PersistedMissionControlRecord,
) => Promise<{ pendingInteraction: MissionPendingInteraction; interactionResponse: string }>;

function handleUnavailableExecutionRecord(args: {
  credentialRequest: MissionCredentialRequest;
  credentials: Record<string, string>;
  pendingInteraction: MissionPendingInteraction;
}): CredentialExecution {
  const { credentialRequest, credentials, pendingInteraction } = args;
  const { toolId, toolName, executionId, missingCredentials } = credentialRequest;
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
  return {
    status: 'completed',
    toolId,
    output: { error: 'The original execution record is unavailable; the action outcome is unknown.' },
    outcomeKnown: false,
  };
}

function throwForFailedSubmission(args: {
  execution: CredentialExecution | undefined;
  status: number;
  credentialRequest: MissionCredentialRequest;
}): never {
  const { execution, status, credentialRequest } = args;
  const remaining = execution?.request?.missingCredentials
    ?.map((credential) => credential.label || credential.key)
    .filter((value): value is string => typeof value === 'string');
  const cause = execution?.error || `Credential submission failed (${status})`;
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
    status >= 500 ? 502 : status === 409 ? 409 : 422,
    {
      executionId: credentialRequest.executionId,
      toolId: credentialRequest.toolId,
      ...(classification ? { classification } : {}),
    },
  );
}

async function submitCredentials(
  deps: CredentialSubmissionDeps,
  args: {
    credentialRequest: MissionCredentialRequest;
    credentials: Record<string, string>;
    pendingInteraction: MissionPendingInteraction;
  },
): Promise<CredentialExecution | undefined> {
  const { httpRequest, interServiceTimeoutMs } = deps;
  const { credentialRequest, credentials, pendingInteraction } = args;
  const toolExecutorUrl = (process.env.TOOL_EXECUTOR_URL || 'http://tool-executor:3500').replace(/\/+$/, '');
  let execution: CredentialExecution | undefined;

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
      execution = JSON.parse(bodyText) as CredentialExecution;
    } catch {
      throw new Stage7Error(
        `The Tool Executor returned an invalid credential submission response (${response.status}).`,
        response.status >= 400 && response.status < 500 ? 422 : 502,
      );
    }

    if (response.status === 409 && execution?.details?.code === 'EXECUTION_RECORD_UNAVAILABLE') {
      execution = handleUnavailableExecutionRecord({ credentialRequest, credentials, pendingInteraction });
    } else if (!execution || !response.ok || execution.status !== 'completed') {
      throwForFailedSubmission({ execution, status: response.status, credentialRequest });
    }
  } catch (error) {
    if (error instanceof Stage7Error) throw error;
    throw new Stage7Error(
      `Credential submission failed for tool "${credentialRequest.toolName}": ${error instanceof Error ? error.message : String(error)}`,
      502,
      { executionId: credentialRequest.executionId },
    );
  }

  return execution;
}

function applyExecutionOutcome(
  deps: CredentialSubmissionDeps,
  args: {
    pendingInteraction: MissionPendingInteraction;
    credentialRequest: MissionCredentialRequest;
    execution: CredentialExecution | undefined;
    interactionResponse: string | undefined;
  },
): { pendingInteraction: MissionPendingInteraction; interactionResponse: string | undefined } {
  const { sanitizeActionReceipts, failedToolOutput } = deps;
  const { credentialRequest, execution } = args;
  if (!execution) {
    return { pendingInteraction: args.pendingInteraction, interactionResponse: args.interactionResponse };
  }
  let { pendingInteraction } = args;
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
  const interactionResponse = outcomeUnknown
    ? `The requested values were saved securely, but the outcome of "${credentialRequest.toolName}" is unknown. Do not repeat the action; investigate its result.`
    : failed
      ? `The requested values were securely supplied, but "${credentialRequest.toolName}" failed: ${execution.error || 'see the recorded result'}. ${execution.classified?.remediation || 'Examine the recorded result and continue with a safe alternative.'}`
      : `The requested values were securely supplied. Tool Executor completed "${credentialRequest.toolName}". Use that verified result and do not repeat the action.`;
  return { pendingInteraction, interactionResponse };
}

async function handleCredentialRequestWithDeps(
  deps: CredentialSubmissionDeps,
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
  const credentials = await deps.resolveCredentials({ credentialRequest, interactionResponse, continuation });
  const execution = await submitCredentials(deps, { credentialRequest, credentials, pendingInteraction });
  const result = applyExecutionOutcome(deps, { pendingInteraction, credentialRequest, execution, interactionResponse });
  return { pendingInteraction: result.pendingInteraction, interactionResponse: result.interactionResponse! };
}

export function createCredentialSubmissionHandler(deps: CredentialSubmissionDeps) {
  async function handleCredentialRequest(
    pendingInteraction: MissionPendingInteraction,
    interactionResponse: string | undefined,
    continuation: {
      useConfiguredCredentials?: boolean;
      continueWithMessage?: boolean;
      headers?: Record<string, string>;
    },
    record: PersistedMissionControlRecord,
  ): Promise<{ pendingInteraction: MissionPendingInteraction; interactionResponse: string }> {
    return handleCredentialRequestWithDeps(deps, pendingInteraction, interactionResponse, continuation, record);
  }

  return { handleCredentialRequest };
}
