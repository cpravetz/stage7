import type {
  AssistantWorkspace,
  StateTransitionEvent,
  WorkflowState,
  WorkspaceApprovalEntry,
  WorkspaceExecutionEntry,
} from '../../types';

export interface WorkspaceFilter {
  assistant?: string;
  productObject?: string;
  workflowState?: WorkflowState;
  createdAfter?: Date;
  createdBefore?: Date;
}

export function validateObjectContextIn(
  workspaces: Map<string, AssistantWorkspace>,
  workspaceId: string,
  objectId: string,
): { valid: boolean; workspace?: AssistantWorkspace; error?: string } {
  const ws = workspaces.get(workspaceId);
  if (!ws) {
    return { valid: false, error: `Workspace ${workspaceId} not found` };
  }
  if (ws.productObject !== objectId) {
    return {
      valid: false,
      workspace: ws,
      error: `Object context mismatch: workspace is for "${ws.productObject}" but received "${objectId}"`,
    };
  }
  return { valid: true, workspace: ws };
}

export function getApprovalSummaryFor(
  ws: AssistantWorkspace,
): { approvals: WorkspaceApprovalEntry[]; pending: WorkspaceApprovalEntry[]; lastActor?: string } {
  const pending = ws.approvalHistory.filter(e => e.state === 'draft' || e.state === 'recommendation');
  return {
    approvals: ws.approvalHistory,
    pending,
    lastActor: ws.approvalHistory.length > 0 ? ws.approvalHistory[ws.approvalHistory.length - 1].actor : undefined,
  };
}

export function getExecutionSummaryFor(
  ws: AssistantWorkspace,
): { executions: WorkspaceExecutionEntry[]; lastStatus?: 'completed' | 'failed'; lastResultId?: string } {
  const lastExec = ws.executionHistory[ws.executionHistory.length - 1];
  return {
    executions: ws.executionHistory,
    lastStatus: lastExec?.status,
    lastResultId: ws.lastResultId,
  };
}

export function getStateHistoryFor(ws: AssistantWorkspace): StateTransitionEvent[] {
  return [...ws.stateHistory];
}

export function filterWorkspacesList(
  workspaces: Map<string, AssistantWorkspace>,
  filter: WorkspaceFilter,
): AssistantWorkspace[] {
  let results = [...workspaces.values()];
  if (filter.assistant) results = results.filter(ws => ws.assistant === filter.assistant);
  if (filter.productObject) results = results.filter(ws => ws.productObject === filter.productObject);
  if (filter.workflowState) results = results.filter(ws => ws.workflowState === filter.workflowState);
  if (filter.createdAfter) results = results.filter(ws => ws.createdAt >= filter.createdAfter!);
  if (filter.createdBefore) results = results.filter(ws => ws.createdAt <= filter.createdBefore!);
  return results;
}
