import type { AssistantWorkflow } from '../adk/workflow-common';
import type {
  AssistantWorkspace,
  RuntimeWorkflow,
  StateTransitionEvent,
  WorkflowState,
  WorkspaceApprovalEntry,
  WorkspaceExecutionEntry,
  WorkspaceRevision,
} from '../types';
import {
  deleteDocument as deleteDocumentFn,
  loadWorkspaces,
  persistDocument as persistDocumentFn,
  persistWorkspace,
  saveWorkspaces,
} from './assistant-workspace/persistence';
import { appendRevision } from './assistant-workspace/revisions';
import {
  buildRuntimeWorkflow as buildRuntimeWorkflowSnapshot,
  deriveNextActions as deriveNextActionsFn,
  deriveNextStep as deriveNextStepFn,
} from './assistant-workspace/runtime-workflow';
import { getAllowedTransitionsFor } from './assistant-workspace/transitions';
import {
  createOrResumeWorkspaceIn,
  createWorkspaceIn,
  deleteWorkspaceIn,
  recordApprovalIn,
  recordExecutionFromResultIn,
  recordExecutionIn,
  resetWorkspaceIn,
  resumeFromRevisionIn,
  setLastResultIn,
  setNextActionsIn,
  transitionToIn,
  updateWorkflowStateIn,
  updateWorkspaceIn,
  type WorkspaceOpsContext,
} from './assistant-workspace/workspace-operations';
import {
  filterWorkspacesList,
  getApprovalSummaryFor,
  getExecutionSummaryFor,
  getStateHistoryFor,
  validateObjectContextIn,
  type WorkspaceFilter,
} from './assistant-workspace/workspace-queries';

export class AssistantWorkspaceManager {
  private workspaces: Map<string, AssistantWorkspace> = new Map();
  private revisions: Map<string, WorkspaceRevision[]> = new Map();

  constructor() {
    this.load();
  }

  private get opsContext(): WorkspaceOpsContext {
    return {
      workspaces: this.workspaces,
      revisions: this.revisions,
      persist: (workspaceId: string) => this.persistWorkspace(workspaceId),
      deleteDocument: (id: string) => this.deleteDocument(id),
    };
  }

  private async persistDocument(collection: string, id: string, data: Record<string, unknown>): Promise<void> {
    return persistDocumentFn(collection, id, data);
  }

  private async deleteDocument(id: string): Promise<void> {
    return deleteDocumentFn(id);
  }

  private async save(): Promise<void> {
    return saveWorkspaces(this.workspaces, this.revisions);
  }

  // Fire-and-forget wrapper so synchronous API methods don't have to await.
  // Persists only the given workspace: a mutation on one workspace must not
  // rewrite every workspace in memory (thousands of rows) to MongoDB.
  public persistWorkspace(workspaceId: string): void {
    persistWorkspace(this.workspaces, this.revisions, workspaceId).catch(() => {});
  }

  /** Persist every workspace. Explicit/administrative only — not for mutations. */
  public persist(): void {
    this.save().catch(() => {});
  }

  private async load(): Promise<void> {
    return loadWorkspaces(this.workspaces, this.revisions);
  }

  private createRevision(workspaceId: string, trigger: WorkspaceRevision['trigger'], metadata?: Record<string, unknown>): void {
    appendRevision(this.workspaces, this.revisions, workspaceId, trigger, metadata);
  }

  createWorkspace(assistant: string, productObject: string): AssistantWorkspace {
    return createWorkspaceIn(this.opsContext, assistant, productObject);
  }

  /**
   * Create a new workspace or resume an existing one for the same
   * assistant/product object pair. Returns the workspace plus whether it
   * was resumed (true) or freshly created (false).
   */
  createOrResumeWorkspace(
    assistant: string,
    productObject: string,
    opts?: { workspaceId?: string; context?: Record<string, unknown> }
  ): { workspace: AssistantWorkspace; resumed: boolean } {
    return createOrResumeWorkspaceIn(this.opsContext, assistant, productObject, opts);
  }

  /**
   * Link an execution result into a workspace's history, updating the
   * workflow state and last result id when appropriate.
   */
  recordExecutionFromResult(
    workspaceId: string,
    execution: { executionId: string; toolId: string; toolName?: string; status: 'completed' | 'failed'; startedAt: Date; completedAt?: Date; workflowState?: WorkflowState }
  ): AssistantWorkspace | null {
    return recordExecutionFromResultIn(this.opsContext, workspaceId, execution);
  }

  getWorkspace(workspaceId: string): AssistantWorkspace | undefined {
    return this.workspaces.get(workspaceId);
  }

  updateWorkflowState(workspaceId: string, state: WorkflowState): boolean { return updateWorkflowStateIn(this.opsContext, workspaceId, state); }
  setNextActions(workspaceId: string, actions: string[]): boolean { return setNextActionsIn(this.opsContext, workspaceId, actions); }
  recordApproval(workspaceId: string, entry: WorkspaceApprovalEntry): boolean { return recordApprovalIn(this.opsContext, workspaceId, entry); }
  recordExecution(workspaceId: string, entry: WorkspaceExecutionEntry): boolean { return recordExecutionIn(this.opsContext, workspaceId, entry); }
  setLastResult(workspaceId: string, resultId: string): boolean { return setLastResultIn(this.opsContext, workspaceId, resultId); }
  updateWorkspace(workspaceId: string, data: Record<string, unknown>): boolean { return updateWorkspaceIn(this.opsContext, workspaceId, data); }

  validateObjectContext(workspaceId: string, objectId: string): { valid: boolean; workspace?: AssistantWorkspace; error?: string } {
    return validateObjectContextIn(this.workspaces, workspaceId, objectId);
  }
  transitionTo(workspaceId: string, state: WorkflowState): boolean { return transitionToIn(this.opsContext, workspaceId, state); }
  getAllowedTransitions(workspaceId: string): WorkflowState[] {
    const ws = this.workspaces.get(workspaceId);
    return ws ? getAllowedTransitionsFor(ws.workflowState) : [];
  }
  getApprovalSummary(workspaceId: string): { approvals: WorkspaceApprovalEntry[]; pending: WorkspaceApprovalEntry[]; lastActor?: string } | null {
    const ws = this.workspaces.get(workspaceId);
    return ws ? getApprovalSummaryFor(ws) : null;
  }
  getExecutionSummary(workspaceId: string): { executions: WorkspaceExecutionEntry[]; lastStatus?: 'completed' | 'failed'; lastResultId?: string } | null {
    const ws = this.workspaces.get(workspaceId);
    return ws ? getExecutionSummaryFor(ws) : null;
  }
  getStateHistory(workspaceId: string): StateTransitionEvent[] {
    const ws = this.workspaces.get(workspaceId);
    return ws ? getStateHistoryFor(ws) : [];
  }
  getStateTransitionEvents(workspaceId: string): StateTransitionEvent[] {
    return this.getStateHistory(workspaceId);
  }
  getRevisions(workspaceId: string): WorkspaceRevision[] {
    return this.revisions.get(workspaceId) || [];
  }
  getRevision(workspaceId: string, revisionId: string): WorkspaceRevision | undefined {
    return this.revisions.get(workspaceId)?.find(r => r.revisionId === revisionId);
  }
  resumeFromRevision(workspaceId: string, revisionId: string): boolean { return resumeFromRevisionIn(this.opsContext, workspaceId, revisionId); }
  resetWorkspace(workspaceId: string): boolean { return resetWorkspaceIn(this.opsContext, workspaceId); }
  deleteWorkspace(workspaceId: string): boolean { return deleteWorkspaceIn(this.opsContext, workspaceId); }
  getAllWorkspaces(): AssistantWorkspace[] {
    return [...this.workspaces.values()];
  }
  getWorkspacesByAssistant(assistant: string): AssistantWorkspace[] {
    return [...this.workspaces.values()].filter(ws => ws.assistant === assistant);
  }
  filterWorkspaces(filter: WorkspaceFilter): AssistantWorkspace[] {
    return filterWorkspacesList(this.workspaces, filter);
  }
  getWorkspaceCount(): number {
    return this.workspaces.size;
  }
  listWorkspaces(): AssistantWorkspace[] {
    return [...this.workspaces.values()];
  }
  getWorkspacesByState(state: WorkflowState): AssistantWorkspace[] {
    return [...this.workspaces.values()].filter(ws => ws.workflowState === state);
  }
  /**
   * Build a runtime-visible workflow snapshot for a workspace.
   * Integrates workspace identity, the assistant's skills, available/next
   * actions, workflow state, and next step into a single runtime object.
   */
  buildRuntimeWorkflow(workspaceId: string, workflow: AssistantWorkflow, executionId?: string): RuntimeWorkflow | null {
    const ws = this.getWorkspace(workspaceId);
    return ws ? buildRuntimeWorkflowSnapshot(ws, workflow, executionId) : null;
  }

  private deriveNextActions(workflow: AssistantWorkflow, workflowState: WorkflowState): string[] {
    return deriveNextActionsFn(workflow, workflowState);
  }

  private deriveNextStep(workflow: AssistantWorkflow, workflowState: WorkflowState, allowedTransitions: WorkflowState[]): string | undefined {
    return deriveNextStepFn(workflow, workflowState, allowedTransitions);
  }
}
