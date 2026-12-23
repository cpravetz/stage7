import type { Tool } from '../types';
import type { EventOrigin } from '../adk/events';
import type { ToolExecutorState } from './tool-executor-state';
import { recordHauxPresence, tenantIdFromContext } from '../haux/run-seam';

export function findDownstreamEventTriggers(state: ToolExecutorState, eventId: string, emitterId?: string): Tool[] {
  return state.events.findDownstreamEventTriggers(eventId, emitterId);
}

export function dispatchEventTrigger(state: ToolExecutorState, tool: Tool, upstreamData: unknown, workspaceId?: string, loop?: EventOrigin, userId?: string, eventId?: string): Promise<void> {
  return state.events.dispatchEventTrigger(tool, upstreamData, workspaceId, loop, userId, eventId);
}

export function dispatchOutcomeEvent(state: ToolExecutorState, tool: Tool, outcome: 'failed' | 'aborted', reason: string, workspaceId?: string, assistantId?: string, executionId?: string, loop?: EventOrigin): void {
  state.events.dispatchOutcomeEvent(tool, outcome, reason, workspaceId, assistantId, executionId, loop);
  if (executionId) {
    // The run's context (and with it the tenant) was recorded at run start
    // (tool-executor-core executionContexts); the failed/aborted path
    // resolves the same tenant's connection as every other phase (OD-54 D2)
    // instead of hard-coding undefined.
    const tenantId = tenantIdFromContext(state.executionContexts.get(executionId)?.context);
    recordHauxPresence(outcome === 'failed' ? 'run.failed' : 'run.aborted', { executionId, tool, input: {}, assistantId, tenantId }, { status: outcome, error: reason });
  }
}

export function loopOf(state: ToolExecutorState, opts?: { context?: Record<string, unknown>; executionId?: string }): EventOrigin | undefined {
  const raw = opts?.context?.__stage7Loop as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object') return undefined;
  const origin = typeof raw.origin === 'string' && raw.origin ? raw.origin : opts?.executionId;
  const depth = Number.isFinite(raw.depth) ? Number(raw.depth) : 0;
  return origin ? { origin, depth } : undefined;
}

export function liftUserMarker(input: Record<string, unknown>): { input: Record<string, unknown>; userId?: string } {
  if (!('__stage7User' in input)) return { input };
  const { __stage7User, ...rest } = input;
  const userId = typeof __stage7User === 'string' && __stage7User.trim() ? __stage7User.trim() : undefined;
  return { input: rest, ...(userId ? { userId } : {}) };
}

export function stripLoopMarker(input: Record<string, unknown>): Record<string, unknown> {
  if (!('__stage7Loop' in input)) return input;
  const { __stage7Loop: _loop, ...rest } = input;
  void _loop;
  return rest;
}

export function contextUserId(opts?: { context?: Record<string, unknown> }): string | undefined {
  const userId = opts?.context?.userId;
  return typeof userId === 'string' && userId.trim() ? userId.trim() : undefined;
}
