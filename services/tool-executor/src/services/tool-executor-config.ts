import logger from '../utils/logger';
import type { Tool, WorkflowState, CredentialRequest, HandoffRequest, ExecutionRecord } from '../types';
import { AssistantWorkspaceManager } from './AssistantWorkspaceManager';
import { ToolConfigResolver } from './ToolConfig';
import { ToolDispatcher } from './ToolDispatcher';
import { ToolEventDispatcher } from './ToolEventDispatcher';
import type { ExecutionRecordStore } from './ExecutionRecordStore';
import type { PendingApprovalStore } from './PendingApprovalStore';
import { CapabilityBudgetStore, createCapabilityBudgetStore, isRuntimeCompiledSkill, resolveEndpointHost, budgetRefusalReason } from './CapabilityBudgetStore';
import type { ClarificationCheckpointStore } from './ClarificationCheckpointStore';
import { MCPClient, MCPHTTPClient, MCPServerConfig } from './MCPClient';
import type { ToolExecutorState } from './tool-executor-state';

export type { ToolExecutorState } from './tool-executor-state';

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

/**
 * Outcome of classifying a repeated idempotent execution request.
 * `fresh` carries the prior record (if any) so callers can reconcile external state.
 */
export type ExistingExecutionResolution =
  | { kind: 'in_progress'; record: ExecutionRecord }
  | { kind: 'duplicate'; record: ExecutionRecord }
  | { kind: 'pending_credentials'; record: ExecutionRecord; request: CredentialRequest }
  | { kind: 'fresh'; prior: ExecutionRecord | null };

export interface ToolExecutorConfig {
  config: ToolConfigResolver;
  dispatcher: ToolDispatcher;
  events: ToolEventDispatcher;
  executionRecordStore: ExecutionRecordStore;
  pendingApprovals: PendingApprovalStore;
  /** Runtime-compiled skills dispatch only under an active capability budget (OD-35 D4). */
  capabilityBudgets: CapabilityBudgetStore;
  /** Awaiting-input runs pause as resumable checkpoints here (OD-35 D6). */
  clarificationCheckpoints: ClarificationCheckpointStore;
  mcpClients: Map<string, MCPClient | MCPHTTPClient>;
  mcpServerConfigs: Map<string, MCPServerConfig>;
  pendingCredentialRequests: Map<string, PendingCredentialRequest>;
  pendingCredentialOverrides: Map<string, Record<string, string>>;
  nestedExecutionDepth: number;
  currentExecutionApproved: boolean;
  /** The assistant the top-level run belongs to; the `from` side of a delegation contract (OD-35 D5). */
  currentExecutionAssistantId: string | undefined;
  /**
   * Executions whose handler has been reached (OD-35 D7). Terminal saves spread
   * the ToolExecution result over the record, which would otherwise drop the
   * handlerReached marker; this set lets saveExecutionRecord re-stamp it.
   */
  handlerReachedExecutions: Set<string>;
  activeContextObject: string | null;
  executionStates: Map<string, WorkflowState>;
  toolRegistry: Map<string, Tool> | null;
  handoffRequests: Map<string, HandoffRequest>;
  executionContexts: Map<string, { workspaceId?: string; assistantId?: string; context?: Record<string, unknown> }>;
  workspaceManager: AssistantWorkspaceManager | null;
}

export function normalizeExecutionId(requested?: string | null): string | undefined {
  if (typeof requested !== 'string') return undefined;
  const trimmed = requested.trim();
  if (!trimmed || trimmed.length > 200) return undefined;
  if (!/^[A-Za-z0-9._:-]+$/.test(trimmed)) return undefined;
  return trimmed;
}

type RequestedExecutionIdOpts = { executionId?: string; idempotencyKey?: string; requestId?: string; context?: Record<string, unknown> };

export function requestedExecutionId(state: ToolExecutorState | ToolExecutorConfig, input: Record<string, unknown>, opts?: RequestedExecutionIdOpts): string | undefined;
export function requestedExecutionId(input: Record<string, unknown>, opts?: RequestedExecutionIdOpts): string | undefined;
export function requestedExecutionId(
  stateOrInput: ToolExecutorState | ToolExecutorConfig | Record<string, unknown>,
  inputOrOpts?: Record<string, unknown> | RequestedExecutionIdOpts,
  maybeOpts?: RequestedExecutionIdOpts,
): string | undefined {
  const hasState = typeof stateOrInput === 'object' && stateOrInput !== null && 'capabilityBudgets' in stateOrInput && 'pendingCredentialRequests' in stateOrInput;
  const input = (hasState ? inputOrOpts : stateOrInput) as Record<string, unknown>;
  const opts = (hasState ? maybeOpts : inputOrOpts) as RequestedExecutionIdOpts | undefined;
  const ctx = (opts?.context || {}) as Record<string, unknown>;
  return normalizeExecutionId(
    opts?.executionId || opts?.idempotencyKey || opts?.requestId ||
    (input.executionId as string) || (input.idempotencyKey as string) || (input.requestId as string) ||
    (ctx.executionId as string) || (ctx.idempotencyKey as string) || (ctx.requestId as string)
  );
}

export function isTerminalLifecycle(status?: string): boolean {
  return status === 'completed' || status === 'failed';
}

let defaultCapabilityBudgets: CapabilityBudgetStore | undefined;

export function capabilityBudgetRefusal(tool: Tool): string | null;
export function capabilityBudgetRefusal(state: ToolExecutorState | ToolExecutorConfig, tool: Tool): string | null;
export function capabilityBudgetRefusal(
  stateOrTool: ToolExecutorState | ToolExecutorConfig | Tool,
  maybeTool?: Tool,
): string | null {
  const hasState = typeof stateOrTool === 'object' && stateOrTool !== null && 'capabilityBudgets' in stateOrTool;
  const tool = (hasState ? maybeTool : stateOrTool) as Tool;
  const state = hasState ? (stateOrTool as ToolExecutorState | ToolExecutorConfig) : undefined;
  if (!isRuntimeCompiledSkill(tool)) return null;
  if (!defaultCapabilityBudgets) defaultCapabilityBudgets = createCapabilityBudgetStore();
  const budgets = state ? state.capabilityBudgets : defaultCapabilityBudgets;
  const budget = budgets.latestForTool(tool.id);
  const { host, unparseable } = resolveEndpointHost(tool);
  const refusal = budgetRefusalReason(budget, new Date(), host, unparseable);
  if (refusal) {
    logger.warn({ toolId: tool.id, budgetId: budget?.id }, `Capability budget refused dispatch: ${refusal}`);
  }
  return refusal;
}
