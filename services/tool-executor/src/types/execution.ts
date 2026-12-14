import type { ClassifiedError } from '../utils/ErrorHandler';
import type { CredentialRequest } from './credentials';
import type { Tool } from './tool';
import type { RuntimeWorkflow, WorkflowState } from './workflow';

export type ExecutionLifecycleState =
  | 'not_started'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'pending_credentials'
  /** The run ended with an awaitInput result and a resumable checkpoint (OD-35 D6). */
  | 'awaiting_input';

export interface ExecutionReconciliation {
  idempotencyKey?: string;
  providerRequestId?: string;
  outcomeKnown?: boolean;
  lookupAttempted?: boolean;
  lookupStatus?: string;
  lookupOutcome?: string;
  duplicatePrevented?: boolean;
  provider?: string;
  note?: string;
  [key: string]: unknown;
}

export interface ToolExecution {
  executionId: string;
  /** Stable client-supplied idempotency key when provided; defaults to executionId. */
  idempotencyKey?: string;
  toolId: string;
  toolName?: string;
  input: Record<string, unknown>;
  output?: Record<string, unknown>;
  error?: string;
  status: ExecutionLifecycleState;
  workflowState?: WorkflowState;
  startedAt: Date;
  completedAt?: Date;
  workspaceId?: string;
  assistantId?: string;
  context?: Record<string, unknown>;
  runtimeWorkflow?: RuntimeWorkflow;
  metadata?: Record<string, unknown>;
  reconciliation?: ExecutionReconciliation;
  updatedAt?: Date;
  /**
   * Why the tool failed and who can fix it. Carried so the agent (and the
   * Mission Director) can adapt instead of being handed a bare "internal server
   * error": `owner: 'self'` means the executor already tried; `agent` means
   * change inputs; `user` means credentials.
   */
  classified?: ClassifiedError;
}

/** Durable execution record used for retrieval/idempotency/credential resume across restarts. */
export interface ExecutionRecord extends ToolExecution {
  version: number;
  pendingCredentialRequest?: CredentialRequest;
}

export interface ExecutionResult {
  executionId: string;
  idempotencyKey?: string;
  toolId: string;
  toolName?: string;
  status: ExecutionLifecycleState;
  output?: unknown;
  error?: string;
  startedAt: Date;
  completedAt?: Date;
  metadata?: Record<string, unknown>;
  workspaceId?: string;
  assistantId?: string;
  context?: Record<string, unknown>;
  reconciliation?: ExecutionReconciliation;
}

export interface ExecutionRequest {
  tool: Tool;
  input: Record<string, unknown>;
  credentials?: Record<string, string>;
  dryRun?: boolean;
  confirmation?: boolean;
  timeout?: number;
  context?: Record<string, unknown>;
  isSkill?: boolean;
  workspaceId?: string;
  assistantId?: string;
  /** Stable client-supplied idempotency/execution key for dedup + retrieval. */
  executionId?: string;
  idempotencyKey?: string;
  requestId?: string;
}
