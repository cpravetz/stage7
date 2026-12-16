import { MissionAttribution, Plan, type ActionReceiptLike } from '@stage7/shared';

export interface WorkflowInput extends MissionAttribution {
  missionId: string;
  tenantId: string;
  assistantId: string;
  prompt: string;
  contextChunks?: Array<{ content: string; tokens: number; priority: number }>;
  metadata?: Record<string, unknown>;
  startedAt?: number;
  // Resume support: skip already-completed phases/tasks
  resumeFromPhaseId?: string;
  resumeFromTaskId?: string;
  completedPhases?: string[];
  completedTasks?: MissionTaskCheckpoint[];
  retryGuidance?: string;
  clarificationAnswers?: string[];
  interactionResponse?: string;
  userMessages?: string[];
}

export interface MissionTaskCheckpoint {
  phaseId: string;
  taskId: string;
}

export interface MissionCredentialRequest {
  executionId: string;
  toolId: string;
  toolName: string;
  missingCredentials: Array<{ key: string; label: string }>;
}

export interface MissionPendingInteraction {
  kind: 'user_input' | 'mcp_permission';
  phaseId: string;
  taskId: string;
  taskTitle: string;
  agentRole: string;
  question?: string;
  credentialRequest?: MissionCredentialRequest;
  requestId?: string;
  permission?: {
    toolName: string;
    toolDescription?: string;
    publisher?: string;
    trustTier?: string;
    sideEffectClass?: string;
    dataClasses: string[];
    credentials: { needed: boolean; source?: string; keys: string[] };
    defaultScope: string;
    availableScopes: string[];
    expiresAt?: string;
    explanation: string;
  };
  actionReceipts?: Array<ActionReceiptLike & {
    isError: boolean;
    content: string;
    outcome: 'success' | 'failure' | 'denied' | 'question_asked' | 'permission_required';
    actionKey?: string;
    fallbackForToolId?: string;
    resolvedToolId?: string;
  }>;
  resumeCount: number;
}

export interface MissionActivityCheckpoint {
  version: 1;
  plan?: Plan;
  completedTasks?: MissionTaskCheckpoint[];
  completedPhases?: string[];
  pendingInteraction?: MissionPendingInteraction;
}

export interface WorkflowResult {
  missionId: string;
  status: 'completed' | 'failed' | 'canceled' | 'continued-as-new' | 'awaiting_review' | 'incomplete' | 'paused' | 'pausing' | 'canceling';
  output?: unknown;
  error?: string;
  startedAt: number;
  completedAt?: number;
  input?: WorkflowInput;
}

export interface WorkflowState {
  missionId: string;
  currentStep: number;
  totalSteps: number;
  history: Array<{
    step: number;
    status: 'pending' | 'running' | 'completed' | 'failed';
    startedAt?: number;
    completedAt?: number;
    result?: unknown;
    error?: string;
  }>;
}

export interface ActivityResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}
