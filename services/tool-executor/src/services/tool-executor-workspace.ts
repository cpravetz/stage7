import logger from '../utils/logger';
import type { Tool, ToolExecution } from '../types';
import { allWorkflows } from '../data/skills';
import type { AssistantWorkflow } from '../adk/workflow-common';
import type { AssistantWorkspaceManager } from '../services/AssistantWorkspaceManager';
import type { ToolExecutorConfig } from './tool-executor-config';
import { generateApprovalSummary } from './tool-executor-approvals';

export interface WorkspaceExecutionOpts {
  workspaceId?: string;
  assistantId?: string;
  context?: Record<string, unknown>;
}

// Both spec signatures (no config argument) and ToolExecutorConfig-first
// forms are supported. Existing callers pass ToolExecutorState, which is
// structurally a ToolExecutorConfig, so they resolve to the config overload.
function isWorkspaceConfig(value: unknown): value is ToolExecutorConfig {
  if (typeof value !== 'object' || value === null) return false;
  if ('id' in value || 'executionId' in value) return false;
  return 'workspaceManager' in value
    || 'capabilityBudgets' in value
    || 'executionRecordStore' in value
    || 'pendingCredentialRequests' in value;
}

export function normalizeAssistantId(assistantId?: string): string;
export function normalizeAssistantId(config: ToolExecutorConfig, assistantId?: string): string;
export function normalizeAssistantId(
  configOrAssistantId?: string | ToolExecutorConfig,
  maybeAssistantId?: string,
): string {
  const assistantId = isWorkspaceConfig(configOrAssistantId) ? maybeAssistantId : configOrAssistantId;
  return (assistantId || '')
    .replace(/-canonical-assistant$/i, '')
    .replace(/_/g, '-')
    .trim()
    .toLowerCase();
}

export function findWorkflow(assistantId?: string): AssistantWorkflow | undefined;
export function findWorkflow(config: ToolExecutorConfig, assistantId?: string): AssistantWorkflow | undefined;
export function findWorkflow(
  configOrAssistantId?: string | ToolExecutorConfig,
  maybeAssistantId?: string,
): AssistantWorkflow | undefined {
  const assistantId = isWorkspaceConfig(configOrAssistantId) ? maybeAssistantId : configOrAssistantId;
  if (!assistantId) return undefined;
  const normalized = normalizeAssistantId(assistantId);
  return allWorkflows.find((workflow) => (
    normalizeAssistantId(workflow.assistant) === normalized ||
    workflow.assistant.toLowerCase() === assistantId.toLowerCase()
  ));
}

/**
 * The assistant a Tool belongs to, by workflow ownership — the same resolution
 * ToolEventDispatcher uses, so a handoff contract names the same assistants on
 * both wiring sites (OD-35 D5).
 */
export function assistantOwnerOf(tool: Tool): string;
export function assistantOwnerOf(config: ToolExecutorConfig, tool: Tool): string;
export function assistantOwnerOf(
  configOrTool: ToolExecutorConfig | Tool,
  maybeTool?: Tool,
): string {
  const tool = (isWorkspaceConfig(configOrTool) ? maybeTool : configOrTool) as Tool;
  for (const workflow of allWorkflows) {
    if ((workflow.skills ?? []).some((skill) => skill.id === tool.id)) {
      return workflow.assistant.trim().toLowerCase();
    }
  }
  return normalizeAssistantId(tool.id);
}

export function ensureWorkspace(
  tool: Tool,
  input: Record<string, unknown>,
  opts?: WorkspaceExecutionOpts,
): { workspaceId?: string; workflow?: AssistantWorkflow };
export function ensureWorkspace(
  config: ToolExecutorConfig,
  tool: Tool,
  input: Record<string, unknown>,
  opts?: WorkspaceExecutionOpts,
): { workspaceId?: string; workflow?: AssistantWorkflow };
export function ensureWorkspace(
  configOrTool: ToolExecutorConfig | Tool,
  toolOrInput: Tool | Record<string, unknown>,
  inputOrOpts?: Record<string, unknown> | WorkspaceExecutionOpts,
  maybeOpts?: WorkspaceExecutionOpts,
): { workspaceId?: string; workflow?: AssistantWorkflow } {
  const opts = (isWorkspaceConfig(configOrTool) ? maybeOpts : inputOrOpts) as WorkspaceExecutionOpts | undefined;
  const workspaceManager: AssistantWorkspaceManager | null = isWorkspaceConfig(configOrTool) ? configOrTool.workspaceManager : null;
  if (!workspaceManager) {
    return { workspaceId: opts?.workspaceId, workflow: findWorkflow(opts?.assistantId) };
  }

  const workflow = findWorkflow(opts?.assistantId);
  if (opts?.workspaceId) {
    const existing = workspaceManager.getWorkspace(opts.workspaceId);
    if (!existing && workflow) {
      const created = workspaceManager.createWorkspace(
        workflow.assistant,
        workflow.productObject,
      );
      if (opts.context) created.context = { ...opts.context };
      return { workspaceId: created.workspaceId, workflow };
    }
    if (existing && opts.context) {
      existing.context = { ...(existing.context || {}), ...opts.context };
      existing.updatedAt = new Date();
      workspaceManager.persistWorkspace(existing.workspaceId);
    }
    return { workspaceId: opts.workspaceId, workflow: workflow || findWorkflow(existing?.assistant) };
  }

  if (opts?.assistantId && workflow) {
    const created = workspaceManager.createOrResumeWorkspace(
      workflow.assistant,
      workflow.productObject,
      { context: opts.context },
    ).workspace;
    return { workspaceId: created.workspaceId, workflow };
  }

  return { workspaceId: opts?.workspaceId, workflow };
}

export function recordWorkspaceExecution(
  execution: ToolExecution,
  tool: Tool,
  opts?: WorkspaceExecutionOpts,
  workflow?: AssistantWorkflow,
): void;
export function recordWorkspaceExecution(
  config: ToolExecutorConfig,
  execution: ToolExecution,
  tool: Tool,
  opts?: WorkspaceExecutionOpts,
  workflow?: AssistantWorkflow,
): void;
export function recordWorkspaceExecution(
  configOrExecution: ToolExecutorConfig | ToolExecution,
  executionOrTool: ToolExecution | Tool,
  toolOrOpts?: Tool | WorkspaceExecutionOpts,
  optsOrWorkflow?: WorkspaceExecutionOpts | AssistantWorkflow,
  maybeWorkflow?: AssistantWorkflow,
): void {
  const hasConfig = isWorkspaceConfig(configOrExecution);
  const workspaceManager: AssistantWorkspaceManager | null = hasConfig ? configOrExecution.workspaceManager : null;
  const execution = (hasConfig ? executionOrTool : configOrExecution) as ToolExecution;
  const tool = (hasConfig ? toolOrOpts : executionOrTool) as Tool;
  const opts = (hasConfig ? optsOrWorkflow : toolOrOpts) as WorkspaceExecutionOpts | undefined;
  const workflow = (hasConfig ? maybeWorkflow : optsOrWorkflow) as AssistantWorkflow | undefined;
  if (!workspaceManager || !opts?.workspaceId || !workflow) return;
  try {
    const workspace = workspaceManager.getWorkspace(opts.workspaceId);
    if (!workspace) return;
    workspaceManager.recordExecutionFromResult(opts.workspaceId, {
      executionId: execution.executionId,
      toolId: tool.id,
      toolName: tool.name,
      status: execution.status === 'completed' ? 'completed' : 'failed',
      startedAt: execution.startedAt,
      completedAt: execution.completedAt,
      workflowState: execution.workflowState,
    });
    const runtime = workspaceManager.buildRuntimeWorkflow(opts.workspaceId, workflow, execution.executionId);
    if (runtime) workspaceManager.setNextActions(opts.workspaceId, runtime.nextActions);
  } catch (error) {
    logger.warn({ workspaceId: opts.workspaceId, error: error instanceof Error ? error.message : String(error) }, 'Failed to update workflow workspace');
  }
}

export function recordWorkspaceApproval(
  tool: Tool,
  input: Record<string, unknown>,
  executionId: string,
  opts?: WorkspaceExecutionOpts,
): void;
export function recordWorkspaceApproval(
  config: ToolExecutorConfig,
  tool: Tool,
  input: Record<string, unknown>,
  executionId: string,
  opts?: WorkspaceExecutionOpts,
): void;
export function recordWorkspaceApproval(
  configOrTool: ToolExecutorConfig | Tool,
  toolOrInput: Tool | Record<string, unknown>,
  inputOrExecutionId: Record<string, unknown> | string,
  executionIdOrOpts?: string | WorkspaceExecutionOpts,
  maybeOpts?: WorkspaceExecutionOpts,
): void {
  const hasConfig = isWorkspaceConfig(configOrTool);
  const workspaceManager: AssistantWorkspaceManager | null = hasConfig ? configOrTool.workspaceManager : null;
  const tool = (hasConfig ? toolOrInput : configOrTool) as Tool;
  const input = (hasConfig ? inputOrExecutionId : toolOrInput) as Record<string, unknown>;
  const executionId = (hasConfig ? executionIdOrOpts : inputOrExecutionId) as string;
  const opts = (hasConfig ? maybeOpts : executionIdOrOpts) as WorkspaceExecutionOpts | undefined;
  if (!workspaceManager || !opts?.workspaceId) return;
  try {
    const summary = generateApprovalSummary(tool, input);
    workspaceManager.recordApproval(opts.workspaceId, {
      executionId,
      toolId: tool.id,
      toolName: tool.name,
      state: 'draft',
      actor: 'user',
      scope: summary.scope,
      timestamp: new Date(),
    });
  } catch {
    // Approval history is best-effort; execution safeguards remain authoritative.
  }
}
