import { randomUUID } from 'node:crypto';
import type { Tool, ToolExecution, CredentialRequest, ExecutionRecord } from '../types';
import { CredentialRequiredError } from '../types';
import logger from '../utils/logger';
import { Stage7Error, httpRequest, interServiceTimeoutMs } from '@stage7/shared';
import { credentialProvider } from '../services/CredentialProvider';
import { normalizeExecutionId, isTerminalLifecycle, type ToolExecutorConfig } from './tool-executor-config';
import type { ToolExecutorState } from './tool-executor-state';
import {
  restorePendingCredentialRequest,
  loadExecutionRecord,
  saveExecutionRecord,
  executionFromRecord,
  getExecutionRecord,
} from './tool-executor-records';
import { execute, executeOrRequestCredentials } from './tool-executor-core';
import { transitionTo, getWorkflowState } from './tool-executor-workflow';
import { dispatchOutcomeEvent, loopOf } from './tool-executor-events';
import { resolveNestedTool } from './tool-executor-nested';
import { DEFAULT_CHECKPOINT_TTL_MS, type ClarificationCheckpoint } from './ClarificationCheckpointStore';
import { recordRunTrace } from './RunTrace';

export function isCredentialRequiredError(error: unknown): error is CredentialRequiredError & { request: CredentialRequest } {
  if (error instanceof CredentialRequiredError) return true;
  if (!error || typeof error !== 'object') return false;
  const e: any = error;
  return e.name === 'CredentialRequiredError' || (e.request && Array.isArray(e.request.missingCredentials));
}

/**
 * End the run as a resumable clarification checkpoint (OD-35 D6). The run does
 * not block — nothing in a sandboxed execution can wait on a human — so this
 * persists the question beside the approval store, flips the workflow state to
 * waiting-on-user, and answers with an `awaiting_input` execution.
 */
export async function pauseForClarification(
  config: ToolExecutorConfig & ToolExecutorState,
  tool: Tool,
  input: Record<string, unknown>,
  output: Record<string, unknown>,
  executionId: string,
  startedAt: Date,
  awaitingInput: { question: string; inputField: string },
  opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown> },
): Promise<ToolExecution> {
  const triggerContext = (opts?.context || {}) as Record<string, unknown>;
  const checkpoint: ClarificationCheckpoint = {
    executionId,
    toolId: tool.id,
    toolName: tool.name,
    status: 'waiting',
    question: awaitingInput.question,
    inputField: awaitingInput.inputField,
    input,
    ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
    ...(opts?.assistantId ? { assistantId: opts.assistantId } : {}),
    ...(typeof triggerContext.triggerKey === 'string' ? { triggerKey: triggerContext.triggerKey } : {}),
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + DEFAULT_CHECKPOINT_TTL_MS).toISOString(),
  };
  await config.clarificationCheckpoints.save(checkpoint);
  transitionTo(config, executionId, 'waiting-on-user');
  // The wait reason is the sourced clarification question — the thing the
  // member is actually being asked — not a static placeholder.
  dispatchOutcomeEvent(
    config, tool, 'aborted', awaitingInput.question, opts?.workspaceId, opts?.assistantId, executionId,
    loopOf(config, { ...opts, executionId }),
  );
  recordRunTrace({
    executionId,
    phase: 'execute',
    event: 'run.paused',
    reason: 'awaiting-input',
    detail: { toolId: tool.id, question: awaitingInput.question },
  });
  logger.info({ executionId, toolId: tool.id }, 'Run paused on a clarification checkpoint');
  const result: ToolExecution = {
    executionId,
    idempotencyKey: executionId,
    toolId: tool.id,
    toolName: tool.name,
    input,
    output: output as Record<string, unknown>,
    status: 'awaiting_input',
    workflowState: getWorkflowState(config, executionId),
    startedAt,
    completedAt: new Date(),
    workspaceId: opts?.workspaceId,
    assistantId: opts?.assistantId,
    context: opts?.context,
  };
  await saveExecutionRecord(config, { ...(result as unknown as { version?: number }), version: 0 } as ExecutionRecord);
  return result;
}

/**
 * Resume a paused clarification (OD-35 D6): mark the checkpoint answered and
 * re-dispatch the tool with the answer merged under the checkpoint's input
 * field, as a fresh execution with its own idempotency record.
 */
export async function resumeClarification(
  config: ToolExecutorConfig & ToolExecutorState,
  checkpointExecutionId: string,
  answer: unknown,
  answeredBy?: string,
): Promise<ToolExecution> {
  const checkpoint = await config.clarificationCheckpoints.get(checkpointExecutionId);
  if (!checkpoint) {
    throw new Error(`No clarification checkpoint found for execution ${checkpointExecutionId}.`);
  }
  if (checkpoint.status !== 'waiting') {
    throw new Error(`Clarification checkpoint ${checkpointExecutionId} is ${checkpoint.status}, not waiting for an answer.`);
  }
  const resumedExecutionId = `exec_${randomUUID()}`;
  await config.clarificationCheckpoints.resolve(checkpointExecutionId, 'answered', {
    answer,
    answeredBy,
    answeredAt: new Date().toISOString(),
    resumedExecutionId,
  });
  const tool = resolveNestedTool(config, checkpoint.toolId);
  if (!tool) {
    throw new Error(`Tool ${checkpoint.toolId} from checkpoint ${checkpointExecutionId} is no longer registered.`);
  }
  return execute(config, config, tool, { ...checkpoint.input, [checkpoint.inputField]: answer }, {
    executionId: resumedExecutionId,
    workspaceId: checkpoint.workspaceId,
    assistantId: checkpoint.assistantId,
    context: { ...(checkpoint.triggerKey ? { triggerKey: checkpoint.triggerKey } : {}) },
  });
}

/** Open clarification checkpoints, newest first — the workspace queue (OD-35 D6). */
export async function listClarificationCheckpoints(config: ToolExecutorConfig & ToolExecutorState): Promise<ClarificationCheckpoint[]> {
  const waiting = await config.clarificationCheckpoints.list('waiting');
  return waiting.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getCredentialRequest(config: ToolExecutorConfig & ToolExecutorState, executionId: string): Promise<CredentialRequest | undefined> {
  const key = normalizeExecutionId(executionId) || executionId;
  const pending = config.pendingCredentialRequests.get(key);
  if (pending?.request) return pending.request;
  const record = await getExecutionRecord(config, key);
  return record?.pendingCredentialRequest;
}

export async function submitCredentials(
  config: ToolExecutorConfig & ToolExecutorState,
  executionId: string,
  submission: { credentials: Record<string, string>; storeInVault?: boolean; vaultSecretId?: string; idempotencyKey?: string },
): Promise<ToolExecution | CredentialRequiredError> {
  const key = normalizeExecutionId(executionId) || executionId;
  let pending = config.pendingCredentialRequests.get(key);
  if (!pending) {
    const record = await getExecutionRecord(config, key);
    if (record?.pendingCredentialRequest) restorePendingCredentialRequest(config, record);
    pending = config.pendingCredentialRequests.get(key);
  }
  if (!pending) {
    const existing = await getExecutionRecord(config, key);
    if (existing && isTerminalLifecycle(existing.status)) return executionFromRecord(existing);
    if (!existing) {
      throw new Stage7Error(
        'The original tool execution record is unavailable; its outcome must be verified before repeating the action.',
        409,
        { code: 'EXECUTION_RECORD_UNAVAILABLE', executionId: key },
      );
    }
    throw new Stage7Error('The tool execution is not awaiting credentials.', 409, { executionId: key, status: existing.status });
  }

  const resolvedCredentials: Record<string, string> = {};
  for (const [subKey, submittedValue] of Object.entries(submission.credentials)) {
    const vaultReference = submittedValue.match(/^vault:\/\/([a-zA-Z0-9._-]+)$/);
    if (!vaultReference) {
      resolvedCredentials[subKey] = submittedValue;
      continue;
    }

    let storedValue: string | undefined;
    try {
      storedValue = await credentialProvider.resolve({ vaultSecretId: vaultReference[1] });
    } catch (error) {
      // The vault could not be asked (no service identity, auth service or vault
      // down). That is not the user's mistake and not a missing secret: answer
      // 503 and keep the cause so the mission can report what to fix.
      logger.error({ executionId, credentialKey: subKey, err: error instanceof Error ? error.message : String(error) }, 'Could not reach the vault to resolve a submitted credential');
      throw new Stage7Error(
        `The submitted Vault value for credential "${subKey}" could not be read because the Vault lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        (error as { statusCode?: unknown })?.statusCode === 503 ? 503 : 502,
        { credentialKey: subKey, executionId },
      );
    }
    if (storedValue === undefined) {
      throw new Stage7Error(
        `The submitted Vault reference for credential "${subKey}" does not resolve to a stored secret (vault://${vaultReference[1]}).`,
        422,
        { credentialKey: subKey, executionId },
      );
    }

    let credentialValue = storedValue;
    if (storedValue.trimStart().startsWith('{')) {
      let bundle: unknown;
      try {
        bundle = JSON.parse(storedValue) as unknown;
      } catch {
        throw new Stage7Error(
          `The submitted Vault credential bundle for "${subKey}" is not valid JSON.`,
          422,
          { credentialKey: subKey, executionId },
        );
      }
      if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
        throw new Stage7Error(
          `The submitted credential bundle for "${subKey}" must be a JSON object.`,
          422,
          { credentialKey: subKey, executionId },
        );
      }
      const fieldValue = (bundle as Record<string, unknown>)[subKey];
      if (typeof fieldValue !== 'string') {
        throw new Stage7Error(
          `The submitted credential bundle is missing a string value for "${subKey}".`,
          422,
          { credentialKey: subKey, executionId },
        );
      }
      credentialValue = fieldValue;
    }
    resolvedCredentials[subKey] = credentialValue;
  }

  config.pendingCredentialOverrides.set(pending.tool.id, resolvedCredentials);

  if (submission.storeInVault && submission.vaultSecretId) {
    try {
      const vaultUrl = process.env.VAULT_URL || 'http://vault:4000';
      await httpRequest(`${vaultUrl}/secrets/${submission.vaultSecretId}/encrypt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plaintext: JSON.stringify(submission.credentials) }),
        timeoutMs: interServiceTimeoutMs(),
      });
      logger.info({ executionId, vaultSecretId: submission.vaultSecretId }, 'Credentials stored in Vault');
    } catch (err) {
      logger.warn({ executionId, err: err instanceof Error ? err.message : String(err) }, 'Failed to store credentials in Vault');
    }
  }

  config.pendingCredentialRequests.delete(key);
  await saveExecutionRecord(config, {
    executionId: key,
    idempotencyKey: key,
    toolId: pending.toolId,
    toolName: pending.toolName,
    input: pending.input,
    status: 'in_progress',
    startedAt: new Date(),
    workspaceId: pending.opts?.workspaceId,
    assistantId: pending.opts?.assistantId,
    context: pending.opts?.context,
    version: 0,
  });
  return executeOrRequestCredentials(config, config, pending.tool, pending.input, undefined, { ...(pending.opts || {}), executionId: key, idempotencyKey: key, resumePending: true });
}

export async function retryExecution(
  config: ToolExecutorConfig & ToolExecutorState,
  executionId: string,
): Promise<ToolExecution | CredentialRequiredError> {
  const key = normalizeExecutionId(executionId) || executionId;
  let pending = config.pendingCredentialRequests.get(key);
  if (!pending) {
    const record = await getExecutionRecord(config, key);
    if (record?.pendingCredentialRequest) restorePendingCredentialRequest(config, record);
    pending = config.pendingCredentialRequests.get(key);
  }
  if (!pending) throw new Error(`No pending execution to retry for ${key}`);
  config.pendingCredentialRequests.delete(key);
  // A retry re-saves the receipt as in_progress; it must carry the prior
  // metadata through, or the handlerReached marker (OD-35 D7) would be lost
  // and a retried external-side-effect Skill would re-execute its side effect.
  const priorReceipt = await loadExecutionRecord(config, key);
  await saveExecutionRecord(config, {
    executionId: key, idempotencyKey: key, toolId: pending.toolId, toolName: pending.toolName, input: pending.input,
    status: 'in_progress', startedAt: new Date(), workspaceId: pending.opts?.workspaceId, assistantId: pending.opts?.assistantId,
    context: pending.opts?.context, metadata: priorReceipt?.metadata, version: 0,
  });
  return executeOrRequestCredentials(config, config, pending.tool, pending.input, undefined, { ...(pending.opts || {}), executionId: key, idempotencyKey: key, resumePending: true });
}
