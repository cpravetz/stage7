import { randomUUID } from 'node:crypto';
import type {
  AssistantWorkspace,
  StateTransitionEvent,
  WorkflowState,
  WorkspaceApprovalEntry,
  WorkspaceExecutionEntry,
  WorkspaceRevision,
} from '../../types';
import { appendRevision, touchWorkspace } from './revisions';
import { canTransition } from './transitions';

export interface WorkspaceOpsContext {
  workspaces: Map<string, AssistantWorkspace>;
  revisions: Map<string, WorkspaceRevision[]>;
  /** Persist only this workspace (and its revisions), not the whole in-memory set. */
  persist: (workspaceId: string) => void;
  deleteDocument: (id: string) => Promise<void>;
}

function createRevision(
  ctx: WorkspaceOpsContext,
  workspaceId: string,
  trigger: WorkspaceRevision['trigger'],
  metadata?: Record<string, unknown>,
): void {
  appendRevision(ctx.workspaces, ctx.revisions, workspaceId, trigger, metadata);
}

function touch(
  ctx: WorkspaceOpsContext,
  ws: AssistantWorkspace,
  trigger: WorkspaceRevision['trigger'],
  metadata?: Record<string, unknown>,
): void {
  touchWorkspace(ctx.workspaces, ctx.revisions, ws, trigger, metadata, () => ctx.persist(ws.workspaceId));
}

export function createWorkspaceIn(
  ctx: WorkspaceOpsContext,
  assistant: string,
  productObject: string,
): AssistantWorkspace {
  const workspace: AssistantWorkspace = {
    workspaceId: `ws_${randomUUID()}`,
    assistant,
    productObject,
    workflowState: 'analysis',
    nextActions: [],
    approvalHistory: [],
    executionHistory: [],
    stateHistory: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  ctx.workspaces.set(workspace.workspaceId, workspace);
  createRevision(ctx, workspace.workspaceId, 'create');
  ctx.persist(workspace.workspaceId);
  return workspace;
}

/**
 * Create a new workspace or resume an existing one for the same
 * assistant/product object pair. Returns the workspace plus whether it
 * was resumed (true) or freshly created (false).
 *
 * When the caller supplies a workspaceId it resumes that workspace if it
 * exists. Without one, an existing workspace for the same assistant/product
 * object pair is resumed — otherwise every scheduled trigger fire would mint a
 * brand-new workspace document and revision history, growing the collection
 * without bound.
 */
export function createOrResumeWorkspaceIn(
  ctx: WorkspaceOpsContext,
  assistant: string,
  productObject: string,
  opts?: { workspaceId?: string; context?: Record<string, unknown> },
): { workspace: AssistantWorkspace; resumed: boolean } {
  if (opts?.workspaceId) {
    const existing = ctx.workspaces.get(opts.workspaceId);
    if (existing) {
      if (opts.context) {
        (existing as any).context = { ...((existing as any).context || {}), ...opts.context };
        existing.updatedAt = new Date();
        ctx.persist(existing.workspaceId);
      }
      return { workspace: existing, resumed: true };
    }
  }
  // No usable workspaceId: reuse the most recently updated workspace for the
  // same assistant/product object pair instead of creating a duplicate.
  let previous: AssistantWorkspace | undefined;
  for (const candidate of ctx.workspaces.values()) {
    if (candidate.assistant !== assistant || candidate.productObject !== productObject) continue;
    if (!previous || candidate.updatedAt > previous.updatedAt) previous = candidate;
  }
  if (previous) {
    if (opts?.context) {
      (previous as any).context = { ...((previous as any).context || {}), ...opts.context };
      previous.updatedAt = new Date();
      ctx.persist(previous.workspaceId);
    }
    return { workspace: previous, resumed: true };
  }
  const ws = createWorkspaceIn(ctx, assistant, productObject);
  if (opts?.context) {
    (ws as any).context = { ...opts.context };
    ctx.persist(ws.workspaceId);
  }
  return { workspace: ws, resumed: false };
}

/**
 * Link an execution result into a workspace's history, updating the
 * workflow state and last result id when appropriate.
 */
export function recordExecutionFromResultIn(
  ctx: WorkspaceOpsContext,
  workspaceId: string,
  execution: { executionId: string; toolId: string; toolName?: string; status: 'completed' | 'failed'; startedAt: Date; completedAt?: Date; workflowState?: WorkflowState },
): AssistantWorkspace | null {
  const ws = ctx.workspaces.get(workspaceId);
  if (!ws) return null;
  const entry: WorkspaceExecutionEntry = {
    executionId: execution.executionId,
    toolId: execution.toolId,
    toolName: execution.toolName || execution.toolId,
    workflowState: execution.workflowState || ws.workflowState,
    status: execution.status,
    startedAt: execution.startedAt,
    completedAt: execution.completedAt,
  };
  ws.executionHistory.push(entry);
  if (execution.status === 'completed') ws.lastResultId = execution.executionId;
  touch(ctx, ws, 'execution', { entry });
  return ws;
}

export function updateWorkflowStateIn(ctx: WorkspaceOpsContext, workspaceId: string, state: WorkflowState): boolean {
  const ws = ctx.workspaces.get(workspaceId);
  if (!ws) return false;
  const prevState = ws.workflowState;
  ws.workflowState = state;
  touch(ctx, ws, 'state_change', { previousState: prevState, newState: state });
  return true;
}

export function setNextActionsIn(ctx: WorkspaceOpsContext, workspaceId: string, actions: string[]): boolean {
  const ws = ctx.workspaces.get(workspaceId);
  if (!ws) return false;
  ws.nextActions = actions;
  touch(ctx, ws, 'actions_update', { actions });
  return true;
}

export function recordApprovalIn(
  ctx: WorkspaceOpsContext,
  workspaceId: string,
  entry: WorkspaceApprovalEntry,
): boolean {
  const ws = ctx.workspaces.get(workspaceId);
  if (!ws) return false;
  ws.approvalHistory.push(entry);
  touch(ctx, ws, 'approval', { entry });
  return true;
}

export function recordExecutionIn(
  ctx: WorkspaceOpsContext,
  workspaceId: string,
  entry: WorkspaceExecutionEntry,
): boolean {
  const ws = ctx.workspaces.get(workspaceId);
  if (!ws) return false;
  ws.executionHistory.push(entry);
  touch(ctx, ws, 'execution', { entry });
  return true;
}

export function setLastResultIn(ctx: WorkspaceOpsContext, workspaceId: string, resultId: string): boolean {
  const ws = ctx.workspaces.get(workspaceId);
  if (!ws) return false;
  ws.lastResultId = resultId;
  touch(ctx, ws, 'result_update', { resultId });
  return true;
}

export function updateWorkspaceIn(
  ctx: WorkspaceOpsContext,
  workspaceId: string,
  data: Record<string, unknown>,
): boolean {
  const ws = ctx.workspaces.get(workspaceId);
  if (!ws) return false;
  if (data.runtimeInputs !== undefined && data.runtimeInputs !== null) {
    ws.runtimeInputs = data.runtimeInputs as string | Record<string, unknown>;
  }
  if (data.context !== undefined && typeof data.context === 'object') {
    ws.context = { ...ws.context, ...data.context as Record<string, unknown> };
  }
  if (data.nextActions !== undefined) ws.nextActions = data.nextActions as string[];
  touch(ctx, ws, 'actions_update', { data });
  return true;
}

export function transitionToIn(ctx: WorkspaceOpsContext, workspaceId: string, state: WorkflowState): boolean {
  const ws = ctx.workspaces.get(workspaceId);
  if (!ws) return false;
  if (canTransition(ws.workflowState, state)) {
    const prevState = ws.workflowState;
    ws.workflowState = state;
    ws.updatedAt = new Date();
    const event: StateTransitionEvent = {
      from: prevState,
      to: state,
      timestamp: new Date(),
      trigger: 'transition',
    };
    ws.stateHistory.push(event);
    createRevision(ctx, workspaceId, 'transition', { from: prevState, to: state });
    ctx.persist(workspaceId);
    return true;
  }
  return false;
}

export function resumeFromRevisionIn(
  ctx: WorkspaceOpsContext,
  workspaceId: string,
  revisionId: string,
): boolean {
  const revision = ctx.revisions.get(workspaceId)?.find(r => r.revisionId === revisionId);
  if (!revision || !revision.workspace) return false;
  const restored = revision.workspace;
  restored.updatedAt = new Date();
  ctx.workspaces.set(workspaceId, restored);
  createRevision(ctx, workspaceId, 'resume', { fromRevision: revisionId });
  ctx.persist(workspaceId);
  return true;
}

export function resetWorkspaceIn(ctx: WorkspaceOpsContext, workspaceId: string): boolean {
  const ws = ctx.workspaces.get(workspaceId);
  if (!ws) return false;
  ws.workflowState = 'analysis';
  ws.nextActions = [];
  ws.approvalHistory = [];
  ws.executionHistory = [];
  ws.stateHistory = [];
  ws.lastResultId = undefined;
  touch(ctx, ws, 'reset');
  return true;
}

export function deleteWorkspaceIn(ctx: WorkspaceOpsContext, workspaceId: string): boolean {
  const deleted = ctx.workspaces.delete(workspaceId);
  if (deleted) {
    ctx.revisions.delete(workspaceId);
    ctx.deleteDocument(workspaceId).catch(() => {});
    ctx.deleteDocument(`revisions-${workspaceId}`).catch(() => {});
  }
  return deleted;
}
