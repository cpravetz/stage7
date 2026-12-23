import { randomUUID } from 'node:crypto';
import type { Tool, ToolExecution, ExecutionReconciliation, CredentialRequest } from '../types';
import type { ClassifiedError } from '../utils/ErrorHandler';
import type { PendingCredentialRequest } from './tool-executor-types';
import type { StoreWrite } from '../adk/events';
import type { SandboxRuntimeOptions } from '../executors/CodeExecutor';
import { CredentialRequiredError, ConfirmationRequiredError } from '../types';
import { recordHauxProposal, tenantIdFromContext, recordHauxPresence } from '../haux/run-seam';
import type { ToolExecutorConfig, ToolExecutorState } from './tool-executor-config';
import { requestedExecutionId, normalizeExecutionId, capabilityBudgetRefusal } from './tool-executor-config';
import {
  loadExecutionRecord, saveExecutionRecord, executionFromRecord, mergeExecutionReconciliation,
  receiptBlocksReattempt, reconcileExternalExecution, resolveExistingExecution,
  restorePendingCredentialRequest, withDuplicateReconciliation, providerCapability,
} from './tool-executor-records';
import { ensureWorkspace, recordWorkspaceExecution, recordWorkspaceApproval, findWorkflow } from './tool-executor-workspace';
import { enforceConfirmation, generateApprovalSummary, enqueueApproval } from './tool-executor-approvals';
import { isCredentialRequiredError, pauseForClarification, submitCredentials } from './tool-executor-credentials';
import { dispatchOutcomeEvent, loopOf, stripLoopMarker, contextUserId } from './tool-executor-events';
import { transitionTo, getWorkflowState, buildRuntimeWorkflow } from './tool-executor-workflow';
import { normalizeNestedPayload, extractAwaitingInput } from './tool-executor-helpers';
import { nestedExecutorCallback } from './tool-executor-nested';
import { validateSameContext } from './tool-executor-handoffs';
import { failedStoreWrites, storeWriteFailureText, skillOutputWithFailedWrites } from '../adk/events';
import { recordRunTrace } from './RunTrace';
import { redactSecrets } from './ToolConfig';
import logger from '../utils/logger';
import { SpendLimitReachedError } from '../utils/errors';
import { ErrorHandler } from '../utils/ErrorHandler';

export function runtimeFor(state: ToolExecutorState, tool: any, executionId: string, opts?: { assistantId?: string; context?: Record<string, unknown> }): SandboxRuntimeOptions {
  const declared = (tool as { schemaVersion?: unknown }).schemaVersion;
  const loop = loopOf(state, { ...opts, executionId });
  const userId = contextUserId(opts);
  return {
    executionId,
    ...(opts?.assistantId ? { assistantId: opts.assistantId } : {}),
    ...(typeof opts?.context?.tenantId === 'string' ? { tenantId: opts.context.tenantId as string } : {}),
    ...(userId ? { userId } : {}),
    schemaVersion: typeof declared === 'number' && declared >= 1 ? declared : 1,
    loop: loop
      ? { origin: loop.origin, depth: loop.depth, maxDepth: (state as any).MAX_EVENT_LOOP_DEPTH }
      : { origin: executionId, depth: 0, maxDepth: (state as any).MAX_EVENT_LOOP_DEPTH },
  };
}

export async function execute(config: ToolExecutorConfig, state: ToolExecutorState, tool: Tool, input: Record<string, unknown>, opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown>; executionId?: string; idempotencyKey?: string; requestId?: string; [key: string]: unknown }): Promise<ToolExecution> {
  const requestedId = requestedExecutionId(config, input, opts);
  const executionId = requestedId || `exec_${randomUUID()}`;
  if (config.nestedExecutionDepth === 0) config.currentExecutionAssistantId = opts?.assistantId;
  const startedAt = new Date();
  if (requestedId) {
    const resolution = await resolveExistingExecution(config, executionId, opts?.resumePending);
    if (resolution.kind === 'in_progress') return executionFromRecord(resolution.record);
    if (resolution.kind === 'duplicate') return executionFromRecord(withDuplicateReconciliation(resolution.record, executionId));
    if (resolution.kind === 'pending_credentials') {
      restorePendingCredentialRequest(config, resolution.record);
      return executionFromRecord(resolution.record);
    }
    const reconciliation = await reconcileExternalExecution(config, tool, input, executionId, resolution.prior);
    opts = { ...(opts || {}), __reconciliation: reconciliation };
    const receiptBlock = receiptBlocksReattempt(config, tool, executionId, resolution.prior);
    if (receiptBlock) return executionFromRecord(receiptBlock);
  }
  await saveExecutionRecord(config, {
    executionId,
    idempotencyKey: executionId,
    toolId: tool.id,
    toolName: tool.name,
    input,
    status: 'in_progress',
    startedAt,
    workspaceId: opts?.workspaceId,
    assistantId: opts?.assistantId,
    context: opts?.context,
    reconciliation: (opts as any)?.__reconciliation,
    version: 0,
  });
  recordHauxPresence('run.started', { executionId, tool, input, assistantId: opts?.assistantId, tenantId: tenantIdFromContext(opts?.context) });
  if (opts?.workspaceId || opts?.assistantId || opts?.context) {
    config.executionContexts.set(executionId, {
      workspaceId: opts.workspaceId,
      assistantId: opts.assistantId,
      context: opts.context,
    });
  }
  const workspace = ensureWorkspace(config, tool, input, opts);
  if (workspace.workspaceId) opts = { ...opts, workspaceId: workspace.workspaceId };
  const workflow = workspace.workflow;
  input = stripLoopMarker(input);
  logger.info({ executionId, idempotencyKey: executionId, toolId: tool.id, toolName: tool.name, toolType: tool.type, workspaceId: opts?.workspaceId, assistantId: opts?.assistantId }, 'Tool execution started');
  recordRunTrace({
    executionId,
    phase: 'execute',
    event: 'run.started',
    detail: { toolId: tool.id, toolType: tool.type, workspaceId: opts?.workspaceId },
  });
  const secretValues: string[] = [];
  try {
    enforceConfirmation(state, tool, input, executionId);
    recordHauxProposal({ executionId, tool, input, assistantId: opts?.assistantId, tenantId: tenantIdFromContext(opts?.context) });
    validateSameContext(config, tool, input);
    const configResult = await config.config.validateConfigSchema(tool, input, executionId);
    if (configResult) {
      dispatchOutcomeEvent(state, tool, 'aborted', 'invalid or incomplete configuration', opts?.workspaceId, opts?.assistantId, executionId);
      return configResult;
    }
    const budgetRefusal = capabilityBudgetRefusal(config, tool);
    if (budgetRefusal) {
      throw new Error(`Capability budget refused dispatch of ${tool.id}: ${budgetRefusal}`);
    }
    const { resolved, sources } = await config.config.resolveCredentials(tool, input, executionId);
    const hydratedInput = await config.config.hydrateSecretInputs(tool, { ...input, executionId, idempotencyKey: executionId }, secretValues);
    await saveExecutionRecord(config, {
      executionId,
      idempotencyKey: executionId,
      toolId: tool.id,
      toolName: tool.name,
      input,
      status: 'in_progress',
      startedAt,
      workspaceId: opts?.workspaceId,
      assistantId: opts?.assistantId,
      context: opts?.context,
      reconciliation: (opts as any)?.__reconciliation,
      metadata: { handlerReached: true },
      version: 0,
    });
    config.handlerReachedExecutions.add(executionId);
    const rawOutput = await config.dispatcher.dispatch(tool, hydratedInput, { resolved, sources }, runtimeFor(state, tool, executionId, opts));
    const storedOutput = await config.config.storeSecretOutputs(tool, rawOutput, opts?.context?.tenantId, secretValues);
    const output = redactSecrets(storedOutput, secretValues) as typeof rawOutput;
    config.pendingCredentialOverrides.delete(tool.id);
    const awaitingInput = extractAwaitingInput(output);
    if (awaitingInput) {
      return await pauseForClarification(state, tool, input, output, executionId, startedAt, awaitingInput, opts);
    }
    const executionFailed = Boolean(output && output.error !== undefined);
    const failedWrites = failedStoreWrites((output as { storeWrites?: any[] } | undefined)?.storeWrites);
    const degraded = !executionFailed && failedWrites.length > 0;
    const loop = loopOf(state, { ...opts, executionId });
    if (!executionFailed && !degraded) {
      config.events.dispatchUpstreamEvents(
        tool, output, opts?.workspaceId, opts?.assistantId, executionId, input,
        (output as { storeWrites?: any[] } | undefined)?.storeWrites,
        loop,
        contextUserId(opts),
      );
    } else {
      dispatchOutcomeEvent(state, tool, 'failed', degraded ? storeWriteFailureText(failedWrites) : String(output.error), opts?.workspaceId, opts?.assistantId, executionId, loop);
    }
    const completedAt = new Date();
    logger.info(
      { executionId, toolId: tool.id, status: executionFailed ? 'failed' : 'completed' },
      executionFailed ? 'Tool execution returned a failure result' : 'Tool execution completed',
    );
    if (!executionFailed) transitionTo(config, executionId, 'executed');
    const executorError = typeof output === 'object' && output !== null
      ? (output as { output?: { error?: string } })?.output?.error
      : undefined;
    const reconciliation = (opts as any)?.__reconciliation as ExecutionReconciliation | undefined;
    const mergedOutput = mergeExecutionReconciliation(output, reconciliation);
    const writeFailureText = degraded ? storeWriteFailureText(failedWrites) : undefined;
    const finalOutput = degraded
      ? skillOutputWithFailedWrites(mergedOutput, writeFailureText ?? 'store write failed')
      : mergedOutput;
    const failureText = executionFailed
      ? String((mergedOutput as any)?.error ?? output?.error)
      : degraded
        ? writeFailureText
        : executorError !== undefined
          ? String(executorError)
          : undefined;
    const dispatchClassified = (output as { classified?: ClassifiedError } | undefined)?.classified;
    const classified = executionFailed
      ? dispatchClassified ?? (failureText ? ErrorHandler.classify(failureText, tool.id) : undefined)
      : degraded
        ? ErrorHandler.classify(writeFailureText ?? 'store write failed', tool.id)
        : undefined;
    const result: ToolExecution = {
      executionId,
      idempotencyKey: executionId,
      toolId: tool.id,
      toolName: tool.name,
      input,
      output: finalOutput as any,
      ...(failureText !== undefined ? { error: failureText } : {}),
      status: executionFailed ? 'failed' : 'completed',
      workflowState: getWorkflowState(config, executionId),
      startedAt,
      completedAt,
      ...(classified ? { classified } : {}),
      workspaceId: opts?.workspaceId,
      assistantId: opts?.assistantId,
      context: opts?.context,
      runtimeWorkflow: workflow ? buildRuntimeWorkflow(config, {
        executionId,
        workflow,
        workspaceId: opts?.workspaceId,
        assistantId: opts?.assistantId,
        context: opts?.context,
      }) : undefined,
      reconciliation,
    };
    recordWorkspaceExecution(config, result, tool, opts, workflow);
    await saveExecutionRecord(config, { ...(result as any), version: 0, pendingCredentialRequest: undefined });
    recordRunTrace({
      executionId,
      phase: 'execute',
      event: result.status === 'completed' ? 'run.completed' : 'run.failed',
      ...(failureText !== undefined ? { reason: failureText } : {}),
      detail: { toolId: tool.id, degraded },
    });
    if (!executionFailed && !degraded) {
      recordHauxPresence('run.completed', { executionId, tool, input, assistantId: opts?.assistantId, tenantId: tenantIdFromContext(opts?.context) }, { status: 'completed' });
    }
    return result;
  } catch (error) {
    if (error instanceof ConfirmationRequiredError) {
      dispatchOutcomeEvent(state, tool, 'aborted', 'awaiting user confirmation', opts?.workspaceId, opts?.assistantId, executionId, loopOf(state, { ...opts, executionId }));
      throw error;
    }
    if (error instanceof SpendLimitReachedError) {
      dispatchOutcomeEvent(state, tool, 'aborted', 'LLM spending limit reached', opts?.workspaceId, opts?.assistantId, executionId);
      throw error;
    }
    const completedAt = new Date();
    const errorMessage = String(redactSecrets(error instanceof Error ? error.message : String(error), secretValues));
    dispatchOutcomeEvent(state, tool, 'failed', errorMessage, opts?.workspaceId, opts?.assistantId, executionId);
    logger.error({ executionId, toolId: tool.id, error: errorMessage }, 'Tool execution failed');
    const result: ToolExecution = {
      executionId,
      idempotencyKey: executionId,
      toolId: tool.id,
      toolName: tool.name,
      input,
      error: errorMessage,
      status: 'failed',
      classified: ErrorHandler.classify(errorMessage, tool.id),
      workflowState: getWorkflowState(config, executionId),
      startedAt,
      completedAt,
      workspaceId: opts?.workspaceId,
      assistantId: opts?.assistantId,
      context: opts?.context,
      runtimeWorkflow: workflow ? buildRuntimeWorkflow(config, {
        executionId,
        workflow,
        workspaceId: opts?.workspaceId,
        assistantId: opts?.assistantId,
        context: opts?.context,
      }) : undefined,
      reconciliation: (opts as any)?.__reconciliation,
    };
    recordWorkspaceExecution(config, result, tool, opts, workflow);
    await saveExecutionRecord(config, { ...(result as any), version: 0, pendingCredentialRequest: undefined });
    return result;
  }
}

export async function executeOrRequestCredentials(config: ToolExecutorConfig, state: ToolExecutorState, tool: Tool, input: Record<string, unknown>, providedCredentials?: Record<string, string>, opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown>; executionId?: string; idempotencyKey?: string; requestId?: string; [key: string]: unknown }): Promise<ToolExecution | CredentialRequiredError> {
  const requestedId = requestedExecutionId(config, input, opts);
  const executionId = requestedId || `exec_${randomUUID()}`;
  const startedAt = new Date();
  if (requestedId) {
    const resolution = await resolveExistingExecution(config, executionId, opts?.resumePending);
    if (resolution.kind === 'in_progress') return executionFromRecord(resolution.record);
    if (resolution.kind === 'duplicate') return executionFromRecord(withDuplicateReconciliation(resolution.record, executionId));
    if (resolution.kind === 'pending_credentials') {
      restorePendingCredentialRequest(config, resolution.record);
      if (providedCredentials && Object.keys(providedCredentials).length > 0) {
        config.pendingCredentialOverrides.set(tool.id, providedCredentials);
        const resumed = await submitCredentials(state, executionId, { credentials: providedCredentials });
        if (isCredentialRequiredError(resumed)) return resumed instanceof CredentialRequiredError ? resumed : new CredentialRequiredError((resumed as any).request);
        return resumed;
      }
      return new CredentialRequiredError(resolution.request);
    }
    const reconciliation = await reconcileExternalExecution(config, tool, input, executionId, resolution.prior);
    (opts as any) = { ...(opts || {}), __reconciliation: reconciliation };
    const receiptBlock = receiptBlocksReattempt(config, tool, executionId, resolution.prior);
    if (receiptBlock) return executionFromRecord(receiptBlock);
  }
  await saveExecutionRecord(config, {
    executionId,
    idempotencyKey: executionId,
    toolId: tool.id,
    toolName: tool.name,
    input,
    status: 'in_progress',
    startedAt,
    workspaceId: opts?.workspaceId,
    assistantId: opts?.assistantId,
    context: opts?.context,
    reconciliation: (opts as any)?.__reconciliation,
    version: 0,
  });
  recordHauxPresence('run.started', { executionId, tool, input, assistantId: opts?.assistantId, tenantId: tenantIdFromContext(opts?.context) });
  if (opts?.workspaceId || opts?.assistantId || opts?.context) {
    config.executionContexts.set(executionId, {
      workspaceId: opts.workspaceId,
      assistantId: opts.assistantId,
      context: opts.context,
    });
  }
  const workspace = ensureWorkspace(config, tool, input, opts);
  if (workspace.workspaceId) opts = { ...opts, workspaceId: workspace.workspaceId };
  const workflow = workspace.workflow;
  input = stripLoopMarker(input);
  logger.info({ executionId, idempotencyKey: executionId, toolId: tool.id, toolName: tool.name, toolType: tool.type, workspaceId: opts?.workspaceId, assistantId: opts?.assistantId }, 'Tool execution started');
  if (providedCredentials && Object.keys(providedCredentials).length > 0) {
    config.pendingCredentialOverrides.set(tool.id, providedCredentials);
  }
  const secretValues: string[] = [];
  try {
    enforceConfirmation(state, tool, input, executionId);
    recordHauxProposal({ executionId, tool, input, assistantId: opts?.assistantId, tenantId: tenantIdFromContext(opts?.context) });
    validateSameContext(config, tool, input);
    const configResult = await config.config.validateConfigSchema(tool, input, executionId);
    if (configResult) {
      dispatchOutcomeEvent(state, tool, 'aborted', 'invalid or incomplete configuration', opts?.workspaceId, opts?.assistantId, executionId);
      return configResult;
    }
    const budgetRefusal = capabilityBudgetRefusal(config, tool);
    if (budgetRefusal) {
      throw new Error(`Capability budget refused dispatch of ${tool.id}: ${budgetRefusal}`);
    }
    const { resolved, sources } = await config.config.resolveCredentials(tool, input, executionId);
    const hydratedInput = await config.config.hydrateSecretInputs(tool, { ...input, executionId, idempotencyKey: executionId }, secretValues);
    await saveExecutionRecord(config, {
      executionId,
      idempotencyKey: executionId,
      toolId: tool.id,
      toolName: tool.name,
      input,
      status: 'in_progress',
      startedAt,
      workspaceId: opts?.workspaceId,
      assistantId: opts?.assistantId,
      context: opts?.context,
      reconciliation: (opts as any)?.__reconciliation,
      metadata: { handlerReached: true },
      version: 0,
    });
    config.handlerReachedExecutions.add(executionId);
    const rawOutput = await config.dispatcher.dispatch(tool, hydratedInput, { resolved, sources }, runtimeFor(state, tool, executionId, opts));
    const storedOutput = await config.config.storeSecretOutputs(tool, rawOutput, opts?.context?.tenantId, secretValues);
    const output = redactSecrets(storedOutput, secretValues) as typeof rawOutput;
    config.pendingCredentialOverrides.delete(tool.id);
    const awaitingInput = extractAwaitingInput(output);
    if (awaitingInput) {
      return await pauseForClarification(state, tool, input, output, executionId, startedAt, awaitingInput, opts);
    }
    const executionFailed = Boolean(output && output.error !== undefined);
    const failedWrites = failedStoreWrites((output as { storeWrites?: any[] } | undefined)?.storeWrites);
    const degraded = !executionFailed && failedWrites.length > 0;
    const loop = loopOf(state, { ...opts, executionId });
    if (!executionFailed && !degraded) {
      config.events.dispatchUpstreamEvents(
        tool, output, opts?.workspaceId, opts?.assistantId, executionId, input,
        (output as { storeWrites?: any[] } | undefined)?.storeWrites,
        loop,
        contextUserId(opts),
      );
    } else {
      dispatchOutcomeEvent(state, tool, 'failed', degraded ? storeWriteFailureText(failedWrites) : String(output.error), opts?.workspaceId, opts?.assistantId, executionId, loop);
    }
    const completedAt = new Date();
    logger.info(
      { executionId, toolId: tool.id, status: executionFailed ? 'failed' : 'completed' },
      executionFailed ? 'Tool execution returned a failure result' : 'Tool execution completed',
    );
    if (!executionFailed) transitionTo(config, executionId, 'executed');
    const executorError = typeof output === 'object' && output !== null
      ? (output as { output?: { error?: string } })?.output?.error
      : undefined;
    const reconciliation = (opts as any)?.__reconciliation as ExecutionReconciliation | undefined;
    const mergedOutput = mergeExecutionReconciliation(output, reconciliation);
    const writeFailureText = degraded ? storeWriteFailureText(failedWrites) : undefined;
    const finalOutput = degraded
      ? skillOutputWithFailedWrites(mergedOutput, writeFailureText ?? 'store write failed')
      : mergedOutput;
    const failureText = executionFailed
      ? String((mergedOutput as any)?.error ?? output?.error)
      : degraded
        ? writeFailureText
        : executorError !== undefined
          ? String(executorError)
          : undefined;
    const dispatchClassified = (output as { classified?: ClassifiedError } | undefined)?.classified;
    const classified = executionFailed
      ? dispatchClassified ?? (failureText ? ErrorHandler.classify(failureText, tool.id) : undefined)
      : degraded
        ? ErrorHandler.classify(writeFailureText ?? 'store write failed', tool.id)
        : undefined;
    const result: ToolExecution = {
      executionId,
      idempotencyKey: executionId,
      toolId: tool.id,
      toolName: tool.name,
      input,
      output: finalOutput as any,
      ...(failureText !== undefined ? { error: failureText } : {}),
      status: executionFailed ? 'failed' : 'completed',
      workflowState: getWorkflowState(config, executionId),
      startedAt,
      completedAt,
      ...(classified ? { classified } : {}),
      workspaceId: opts?.workspaceId,
      assistantId: opts?.assistantId,
      context: opts?.context,
      runtimeWorkflow: workflow ? buildRuntimeWorkflow(config, {
        executionId,
        workflow,
        workspaceId: opts?.workspaceId,
        assistantId: opts?.assistantId,
        context: opts?.context,
      }) : undefined,
      reconciliation,
    };
    recordWorkspaceExecution(config, result, tool, opts, workflow);
    await saveExecutionRecord(config, { ...(result as any), version: 0, pendingCredentialRequest: undefined });
    if (!executionFailed && !degraded) {
      recordHauxPresence('run.completed', { executionId, tool, input, assistantId: opts?.assistantId, tenantId: tenantIdFromContext(opts?.context) }, { status: 'completed' });
    }
    return result;
  } catch (error) {
    const completedAt = new Date();
    if (isCredentialRequiredError(error)) {
      const request = (error as any).request as CredentialRequest;
      // The wait reason is the sourced CredentialRequest.message — the
      // missing-credential labels built at request construction — so the
      // Watch rail shows what is actually being asked, never a static
      // literal.
      dispatchOutcomeEvent(state, tool, 'aborted', request.message, opts?.workspaceId, opts?.assistantId, executionId);
      request.executionId = executionId;
      request.idempotencyKey = executionId;
      request.workspaceId = opts?.workspaceId;
      request.assistantId = opts?.assistantId;
      request.context = opts?.context;
      config.pendingCredentialRequests.set(executionId, {
        executionId,
        toolId: tool.id,
        toolName: tool.name,
        tool,
        input,
        request,
        credentials: request.missingCredentials.reduce((acc: Record<string, string | undefined>, mc: { key: string }) => ({ ...acc, [mc.key]: undefined }), {}),
        opts,
      });
      await saveExecutionRecord(config, {
        executionId,
        idempotencyKey: executionId,
        toolId: tool.id,
        toolName: tool.name,
        input,
        status: 'pending_credentials',
        startedAt,
        workspaceId: opts?.workspaceId,
        assistantId: opts?.assistantId,
        context: opts?.context,
        pendingCredentialRequest: request,
        reconciliation: (opts as any)?.__reconciliation,
        version: 0,
      });
      return new CredentialRequiredError(request);
    }
    if (error instanceof ConfirmationRequiredError) {
      dispatchOutcomeEvent(state, tool, 'aborted', 'awaiting user confirmation', opts?.workspaceId, opts?.assistantId, executionId);
      recordWorkspaceApproval(config, tool, input, executionId, opts);
      await enqueueApproval(state, tool, input, executionId, opts);
      throw error;
    }
    if (error instanceof SpendLimitReachedError) {
      dispatchOutcomeEvent(state, tool, 'aborted', 'LLM spending limit reached', opts?.workspaceId, opts?.assistantId, executionId);
      throw error;
    }
    const errorMessage = String(redactSecrets(error instanceof Error ? error.message : String(error), secretValues));
    dispatchOutcomeEvent(state, tool, 'failed', errorMessage, opts?.workspaceId, opts?.assistantId, executionId);
    logger.error({ executionId, toolId: tool.id, error: errorMessage }, 'Tool execution failed');
    const result: ToolExecution = {
      executionId,
      idempotencyKey: executionId,
      toolId: tool.id,
      toolName: tool.name,
      input,
      error: errorMessage,
      status: 'failed',
      classified: ErrorHandler.classify(errorMessage, tool.id),
      workflowState: getWorkflowState(config, executionId),
      startedAt,
      completedAt,
      workspaceId: opts?.workspaceId,
      assistantId: opts?.assistantId,
      context: opts?.context,
      runtimeWorkflow: workflow ? buildRuntimeWorkflow(config, {
        executionId,
        workflow,
        workspaceId: opts?.workspaceId,
        assistantId: opts?.assistantId,
        context: opts?.context,
      }) : undefined,
      reconciliation: (opts as any)?.__reconciliation,
    };
    recordWorkspaceExecution(config, result, tool, opts, workflow);
    await saveExecutionRecord(config, { ...(result as any), version: 0, pendingCredentialRequest: undefined });
    return result;
  }
}
