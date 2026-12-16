import type { Tool } from './tool';

export type WorkflowState = 'analysis' | 'recommendation' | 'draft' | 'approved' | 'executed' | 'rejected' | /** A run paused on a clarification checkpoint (OD-35 D6). */ 'waiting-on-user';

export interface StateTransitionEvent {
  from: WorkflowState;
  to: WorkflowState;
  timestamp: Date;
  trigger?: string;
}

export interface WorkflowStateContract {
  states: WorkflowState[];
  transitions: Record<WorkflowState, WorkflowState[]>;
  initial: WorkflowState;
}

export interface RuntimeWorkflowAction {
  id: string;
  name: string;
  description: string;
  type: Tool['type'];
  confirmBeforeSend?: boolean;
  isSkill?: boolean;
  available: boolean;
  reason?: string;
  actionLabel?: string;
}

export interface RuntimeWorkflow {
  executionId: string;
  workspaceId?: string;
  assistantId?: string;
  assistant?: string;
  productObject?: string;
  flow?: string;
  skills: RuntimeWorkflowAction[];
  workflowState: WorkflowState;
  nextActions: string[];
  allowedTransitions: WorkflowState[];
  stateHistory: StateTransitionEvent[];
  approvalHistory: WorkspaceApprovalEntry[];
  executionHistory: WorkspaceExecutionEntry[];
  lastResultId?: string;
  context: Record<string, unknown>;
  nextStep?: string;
  generatedAt: string;
}

export interface CreateOrResumeWorkspaceRequest {
  assistant: string;
  productObject: string;
  workspaceId?: string;
  context?: Record<string, unknown>;
}

export interface AssistantWorkspace {
  workspaceId: string;
  assistant: string;
  productObject: string;
  workflowState: WorkflowState;
  lastResultId?: string;
  nextActions: string[];
  approvalHistory: WorkspaceApprovalEntry[];
  executionHistory: WorkspaceExecutionEntry[];
  stateHistory: StateTransitionEvent[];
  context?: Record<string, unknown>;
  runtimeInputs?: string | Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface WorkspaceApprovalEntry {
  executionId: string;
  toolId: string;
  toolName: string;
  state: WorkflowState;
  actor: string;
  scope: Record<string, unknown>;
  timestamp: Date;
}

export interface WorkspaceExecutionEntry {
  executionId: string;
  toolId: string;
  toolName: string;
  workflowState: WorkflowState;
  status: 'completed' | 'failed';
  startedAt: Date;
  completedAt?: Date;
}

export type RevisionTrigger = 'create' | 'stage_change' | 'state_change' | 'actions_update' | 'approval' | 'execution' | 'result_update' | 'transition' | 'reset' | 'resume';

export interface WorkspaceRevision {
  revisionId: string;
  workspaceId: string;
  trigger: RevisionTrigger;
  workspace?: AssistantWorkspace;
  timestamp: Date;
  metadata?: Record<string, unknown>;
}

export const WORKFLOW_STATE_MACHINE: WorkflowStateContract = {
  states: ['analysis', 'recommendation', 'draft', 'approved', 'executed', 'rejected', 'waiting-on-user'],
  transitions: {
    analysis: ['recommendation', 'rejected', 'waiting-on-user'],
    recommendation: ['draft', 'rejected', 'waiting-on-user'],
    draft: ['approved', 'rejected', 'waiting-on-user'],
    approved: ['executed', 'rejected', 'waiting-on-user'],
    executed: [],
    rejected: ['draft'],
    // A run paused on a clarification checkpoint (OD-35 D6) rests here.
    'waiting-on-user': [],
  },
  initial: 'analysis',
};
