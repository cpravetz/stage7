import type { Tool, ToolExecution } from '../types';
import { ConfirmationRequiredError } from '../types';
import { ErrorHandler } from '../utils/ErrorHandler';
import { projectHandoff } from '../adk/handoffs';
import { sideEffectClassOf } from '../adk/contracts';
import logger from '../utils/logger';
import { liftUserMarker } from './tool-executor-events';
import { isCredentialRequiredError } from './tool-executor-credentials';
import { normalizeNestedPayload } from './tool-executor-helpers';
import { assistantOwnerOf } from './tool-executor-workspace';
import { executeOrRequestCredentials } from './tool-executor-core';
import type { ToolExecutorConfig } from './tool-executor-config';
import type { ToolExecutorState } from './tool-executor-state';

export const MAX_NESTING_DEPTH = 4;

type NestedSource = ToolExecutorConfig | ToolExecutorState;

export type NestedExecutorCallback = (toolId: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;

function emptyNestedSource(): ToolExecutorState {
  return {
    mcpClients: new Map(),
    mcpServerConfigs: new Map(),
    pendingCredentialRequests: new Map(),
    pendingCredentialOverrides: new Map(),
    nestedExecutionDepth: 0,
    currentExecutionApproved: false,
    currentExecutionAssistantId: undefined,
    handlerReachedExecutions: new Set(),
    capabilityBudgets: undefined,
    clarificationCheckpoints: undefined,
    activeContextObject: null,
    executionStates: new Map(),
    executionContexts: new Map(),
    handoffRequests: new Map(),
    workspaceManager: null,
    toolRegistry: null,
    config: undefined,
    dispatcher: undefined,
    events: undefined,
    executionRecordStore: undefined,
    pendingApprovals: undefined,
    eventLog: undefined,
  } as unknown as ToolExecutorState;
}

function findNestedTool(toolId: string, source?: NestedSource): Tool | undefined {
  const registry = (source ?? emptyNestedSource()).toolRegistry;
  if (!registry) return undefined;
  const direct = registry.get(toolId);
  if (direct) return direct;
  for (const tool of registry.values()) {
    if (tool.name === toolId) return tool;
  }
  return undefined;
}

export function resolveNestedTool(toolId: string): Tool | undefined;
export function resolveNestedTool(source: NestedSource, toolId: string): Tool | undefined;
export function resolveNestedTool(sourceOrToolId: string | NestedSource, maybeToolId?: string): Tool | undefined {
  if (typeof sourceOrToolId === 'string') {
    return findNestedTool(sourceOrToolId, undefined);
  }
  return findNestedTool(maybeToolId as string, sourceOrToolId);
}

export function nestedExecutionDepth(source?: NestedSource): number {
  return (source ?? emptyNestedSource()).nestedExecutionDepth;
}

export function currentExecutionApproved(source?: NestedSource): boolean {
  return (source ?? emptyNestedSource()).currentExecutionApproved;
}

export function currentExecutionAssistantId(source?: NestedSource): string | undefined {
  return (source ?? emptyNestedSource()).currentExecutionAssistantId;
}

export function nestedExecutorCallback(): NestedExecutorCallback;
export function nestedExecutorCallback(source: NestedSource): NestedExecutorCallback;
export function nestedExecutorCallback(source?: NestedSource): NestedExecutorCallback {
  const state = (source ?? emptyNestedSource()) as ToolExecutorState;
  return async (toolId: string, input: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (state.nestedExecutionDepth >= MAX_NESTING_DEPTH) {
      return { success: false, error: `Maximum nesting depth (${MAX_NESTING_DEPTH}) exceeded for tool: ${toolId}` };
    }

    const callee = resolveNestedTool(state, toolId);
    if (!callee) {
      const classified = ErrorHandler.classify(`Tool not found: ${toolId}`, toolId);
      logger.warn({ toolId }, 'Nested tool not found');
      return {
        success: false,
        error: classified.userMessage,
        status: 'not-connected',
        classified: { category: classified.category, severity: classified.severity, message: classified.message, userMessage: classified.userMessage, retryable: classified.retryable },
      };
    }
    // Skills are allowed to delegate to lower-order skills. MAX_NESTING_DEPTH is the real
    // recursion guard, so an isSkill check here only disabled the delegation half of every
    // composite skill (the caller swallowed the refusal and still reported success).
    // A gated skill that would really act still needs approval: a dry run is safe to
    // nest, a live one is not.
    // The approval the caller already cleared propagates. The caller only reaches this
    // callback after enforceConfirmation approved it, so re-deriving the requirement here
    // discards a decision the user already made, at a layer they cannot act on, and no
    // gated skill could ever reach a gated callee. With nothing approved the gate stands.
    const needsApproval = callee.confirmBeforeSend === true || callee.manifest?.confirmBeforeSend === true;
    const inheritedApproval = state.currentExecutionApproved;
    if (needsApproval && input.dryRun !== true && !inheritedApproval) {
      return {
        success: false,
        error: `Nested execution requires confirmation for ${callee.id}; run it directly or pass dryRun.`,
      };
    }
    // Carry the approval into the callee so its own enforceConfirmation admits it.
    const calleeInput = inheritedApproval && input.confirmation !== true
      ? { ...input, confirmation: true }
      : input;

    // A declared handoff contract projects what the caller passes across the
    // assistant boundary (OD-35 D5): keys the contract does not list stay on
    // the caller's side. The executor's control keys (`dryRun`,
    // `confirmation`) are not the caller's payload to promise, so they are
    // re-attached after projection — a contract may not silently strip the
    // gate decision the caller already cleared. No contract crosses whole.
    const calleeOwner = assistantOwnerOf(callee);
    const handoff = projectHandoff(state.currentExecutionAssistantId ?? calleeOwner, calleeOwner, calleeInput);
    const projectedInput = (handoff.payload !== null && typeof handoff.payload === 'object' && !Array.isArray(handoff.payload)
      ? handoff.payload
      : calleeInput) as Record<string, unknown>;
    const finalCalleeInput = handoff.projected
      ? { ...projectedInput, ...(calleeInput.dryRun !== undefined ? { dryRun: calleeInput.dryRun } : {}), ...(calleeInput.confirmation !== undefined ? { confirmation: calleeInput.confirmation } : {}) }
      : calleeInput;

    // An event-fired run inherits the upstream user (OD-25 D1); a plain
    // delegation from a running Skill already runs in that Skill's context.
    const { input: calleeStrippedInput, userId } = liftUserMarker(finalCalleeInput);

    state.nestedExecutionDepth++;
    try {
      const result = await executeOrRequestCredentials(
        state,
        state,
        callee,
        calleeStrippedInput,
        undefined,
        userId ? { context: { userId } } : undefined,
      );
      if (isCredentialRequiredError(result)) {
        return { success: false, error: `Credentials required for nested tool: ${callee.name}` };
      }
      const execResult = result as ToolExecution;
      if (execResult.status === 'completed') {
        const output = execResult.output;
        if (output && typeof output.output === 'string') {
          try {
            const parsed = JSON.parse(output.output);
            if (parsed && typeof parsed === 'object') {
              return parsed as Record<string, unknown>;
            }
          } catch {
            // leave as-is if not JSON
          }
        }
        return normalizeNestedPayload(output);
      }
      if (execResult.status === 'failed') {
        return { success: false, error: execResult.error || 'Nested tool execution failed' };
      }
      return { success: false, error: `Nested tool execution returned unexpected status: ${execResult.status}` };
    } catch (error) {
      if (isCredentialRequiredError(error)) {
        return { success: false, error: `Credentials required for nested tool: ${callee.name}` };
      }
      if (error instanceof ConfirmationRequiredError) {
        return { success: false, error: `Confirmation required for nested tool: ${callee.name}` };
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      return { success: false, error: `Nested tool execution failed: ${errorMessage}` };
    } finally {
      state.nestedExecutionDepth--;
      state.pendingCredentialOverrides.delete(callee.id);
    }
  };
}
