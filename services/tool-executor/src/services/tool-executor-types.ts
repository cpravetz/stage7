import type { Tool, CredentialRequest, ExecutionRecord } from '../types';

export interface PendingCredentialRequest {
  executionId: string;
  toolId: string;
  toolName: string;
  tool: Tool;
  input: Record<string, unknown>;
  request: CredentialRequest;
  credentials: Record<string, string | undefined>;
  opts?: {
    workspaceId?: string;
    assistantId?: string;
    context?: Record<string, unknown>;
    executionId?: string;
    idempotencyKey?: string;
    requestId?: string;
    [key: string]: unknown;
  };
}

export type ExistingExecutionResolution =
  | { kind: 'in_progress'; record: ExecutionRecord }
  | { kind: 'duplicate'; record: ExecutionRecord }
  | { kind: 'pending_credentials'; record: ExecutionRecord; request: CredentialRequest }
  | { kind: 'fresh'; prior: ExecutionRecord | null };
