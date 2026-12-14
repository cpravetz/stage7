import logger from '../utils/logger';
import { logger as sharedLogger } from '@stage7/shared';
import { ConfirmationRequiredError } from '../types';
import type { Tool, ApprovalSummary } from '../types';
import { createPendingApproval } from '../adk/approvals';
import { recordRunTrace } from './RunTrace';
import type { ToolExecutorState } from './tool-executor-state';
import type { ToolExecutorConfig } from './tool-executor-config';
import { setWorkflowState, transitionTo } from './tool-executor-workflow';
import { recordWorkspaceApproval, normalizeAssistantId } from './tool-executor-workspace';
import { saveExecutionRecord } from './tool-executor-records';

export function enforceConfirmation(state: ToolExecutorState, tool: Tool, input: Record<string, unknown>, executionId: string): void {
  const confirmBeforeSend = tool.confirmBeforeSend === true || (tool.manifest?.confirmBeforeSend === true);
  if (state.nestedExecutionDepth === 0) {
    state.currentExecutionApproved = false;
  }
  if (!confirmBeforeSend) {
    setWorkflowState(state, executionId, 'analysis');
    return;
  }
  const hasDryRun = input.dryRun === true;
  const hasConfirmation = input.confirmation === true;
  if (!hasDryRun && !hasConfirmation) {
    setWorkflowState(state, executionId, 'draft');
    const summary = generateApprovalSummary(tool, input);
    logger.info({ executionId, toolId: tool.id, summary }, 'Confirmation required for tool execution');
    throw new ConfirmationRequiredError(tool, summary);
  }
  if (hasConfirmation) {
    state.currentExecutionApproved = true;
    transitionTo(state, executionId, 'approved');
  } else {
    setWorkflowState(state, executionId, 'analysis');
  }
}

export function generateApprovalSummary(tool: Tool, input: Record<string, unknown>): ApprovalSummary {
  const manifest = tool.manifest || {};
  const action = (manifest.action as string) || (manifest.system as string) || tool.name;
  const objectKeys = ['object', 'patient', 'campaign', 'ticket', 'account', 'event', 'lead', 'opportunity'];
  let object: string | undefined;
  for (const key of objectKeys) {
    const val = input[key];
    if (val !== undefined && val !== null && val !== '') {
      object = typeof val === 'string' ? val : JSON.stringify(val);
      break;
    }
  }
  const scope: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'dryRun' || key === 'confirmation') continue;
    scope[key] = value;
  }
  const confirmBeforeSend = tool.confirmBeforeSend === true || (tool.manifest?.confirmBeforeSend === true);
  const affectedRecords = countAffectedRecords(input);
  const expectedSideEffects = inferSideEffects(action, input);
  return {
    toolName: tool.name,
    toolId: tool.id,
    action,
    object,
    scope,
    confirmBeforeSend,
    requiresConfirmation: confirmBeforeSend,
    dryRun: input.dryRun === true,
    affectedRecords,
    expectedSideEffects,
  };
}

export function previewAction(tool: Tool, input: Record<string, unknown>): ApprovalSummary {
  return generateApprovalSummary(tool, input);
}

export function countAffectedRecords(input: Record<string, unknown>): number {
  const arrayKeys = ['records', 'items', 'patients', 'patients', 'leads', 'tickets', 'campaigns', 'accounts', 'events', 'opportunities', 'results', 'rows', 'entries', 'records', 'invoices', 'orders'];
  for (const key of arrayKeys) {
    const val = input[key];
    if (Array.isArray(val)) return val.length;
  }
  if (input.operation && (input.operation === 'delete' || input.operation === 'remove' || input.operation === 'update' || input.operation === 'resolve')) {
    return 1;
  }
  return 0;
}

export function inferSideEffects(action: string, input: Record<string, unknown>): string[] {
  const effects: string[] = [];
  if (input.dryRun === true) {
    effects.push('dry-run: no changes will be persisted');
  }
  const actionLower = action.toLowerCase();
  if (actionLower.includes('create') || actionLower.includes('add') || actionLower.includes('new')) {
    effects.push('creates new record(s)');
  }
  if (actionLower.includes('update') || actionLower.includes('edit') || actionLower.includes('modify')) {
    effects.push('updates existing record(s)');
  }
  if (actionLower.includes('delete') || actionLower.includes('remove') || actionLower.includes('destroy')) {
    effects.push('deletes record(s)');
  }
  if (actionLower.includes('send') || actionLower.includes('dispatch') || actionLower.includes('publish') || actionLower.includes('submit')) {
    effects.push('sends or dispatches to external system');
  }
  if (actionLower.includes('approve') || actionLower.includes('accept') || actionLower.includes('confirm')) {
    effects.push('changes approval state');
  }
  if (actionLower.includes('escalate') || actionLower.includes('flag') || actionLower.includes('alert')) {
    effects.push('triggers notification or escalation');
  }
  if (effects.length === 0) {
    effects.push('executes tool operation');
  }
  return effects;
}

export async function enqueueApproval(
  state: ToolExecutorState,
  tool: Tool,
  input: Record<string, unknown>,
  executionId: string,
  opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown> },
): Promise<void> {
  try {
    const config: ToolExecutorConfig = state;
    const resolvedConfig = state.config.resolveSkillConfig(tool, input);
    const trigger = (opts?.context || {}) as Record<string, unknown>;
    const triggerKind = typeof trigger.triggeredBy === 'string'
      ? (trigger.triggeredBy as 'user' | 'schedule' | 'event')
      : 'user';
    const approval = createPendingApproval({
      executionId,
      toolId: tool.id,
      toolName: tool.name,
      assistantId: opts?.assistantId || normalizeAssistantId(config, tool.id),
      ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
      triggerKind,
      ...(typeof trigger.triggerKey === 'string' ? { triggerKey: trigger.triggerKey } : {}),
      input,
      config: resolvedConfig,
      ...(typeof trigger.approvalTtlMs === 'number' ? { ttlMs: trigger.approvalTtlMs } : {}),
    });
    await state.pendingApprovals.save(approval);
    recordWorkspaceApproval(config, tool, input, executionId, opts);
    await saveExecutionRecord(config, {
      executionId,
      idempotencyKey: executionId,
      toolId: tool.id,
      toolName: tool.name,
      input,
      status: 'in_progress',
      workflowState: 'draft',
      startedAt: new Date(),
      workspaceId: opts?.workspaceId,
      assistantId: opts?.assistantId,
      context: opts?.context,
      version: 0,
    });
    logger.info(
      { executionId, toolId: tool.id, triggerKind, expiresAt: approval.expiresAt },
      'Gated run queued for approval',
    );
    recordRunTrace({
      executionId,
      phase: 'approval',
      event: 'approval.pending',
      detail: { toolId: tool.id, triggerKind, expiresAt: approval.expiresAt },
    });
  } catch (error) {
    sharedLogger.warn(
      { executionId, toolId: tool.id, err: error instanceof Error ? error.message : String(error) },
      'Could not queue pending approval; the confirmation card on the workspace is still authoritative',
    );
  }
}
