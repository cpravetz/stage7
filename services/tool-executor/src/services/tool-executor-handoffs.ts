import { randomUUID } from 'node:crypto';
import logger from '../utils/logger';
import type { Tool, HandoffRequest } from '../types';
import { CrossObjectHandoffError } from '../types';
import { projectHandoff } from '../adk/handoffs';
import { sideEffectClassOf } from '../adk/contracts';
import type { ToolExecutorConfig } from './tool-executor-config';
import type { ToolExecutorState } from './tool-executor-state';
import { CONTEXT_KEYS } from './tool-executor-helpers';

interface HandoffSource {
  handoffRequests: Map<string, HandoffRequest>;
  activeContextObject: string | null;
}

function isHandoffSource(value: unknown): value is ToolExecutorConfig | ToolExecutorState {
  return typeof value === 'object' && value !== null && 'handoffRequests' in value;
}

let defaultHandoffSource: HandoffSource | undefined;

function defaultHandoffSourceValue(): HandoffSource {
  if (!defaultHandoffSource) {
    defaultHandoffSource = { handoffRequests: new Map<string, HandoffRequest>(), activeContextObject: null };
  }
  return defaultHandoffSource;
}

function sourceFrom(value: unknown): HandoffSource {
  if (isHandoffSource(value)) {
    const source = value as ToolExecutorConfig | ToolExecutorState;
    return {
      handoffRequests: source.handoffRequests,
      get activeContextObject(): string | null { return source.activeContextObject ?? null; },
      set activeContextObject(ctx: string | null) { source.activeContextObject = ctx; },
    };
  }
  return defaultHandoffSourceValue();
}

export function extractContext(input: Record<string, unknown>): string | null {
  for (const key of CONTEXT_KEYS) {
    if (input[key] !== undefined && input[key] !== null && input[key] !== '') {
      const val = input[key];
      if (typeof val === 'string') return `${key}:${val}`;
      if (Array.isArray(val) && val.length > 0) return `${key}:${val.map(String).join(',')}`;
      if (typeof val === 'object') return `${key}:${JSON.stringify(val).slice(0, 60)}`;
    }
  }
  return null;
}

export function validateSameContext(tool: Tool, input: Record<string, unknown>): void;
export function validateSameContext(deps: ToolExecutorConfig | ToolExecutorState, tool: Tool, input: Record<string, unknown>): void;
export function validateSameContext(...args: unknown[]): void {
  let tool: Tool;
  let input: Record<string, unknown>;
  if (isHandoffSource(args[0])) {
    tool = args[1] as Tool;
    input = args[2] as Record<string, unknown>;
  } else {
    tool = args[0] as Tool;
    input = args[1] as Record<string, unknown>;
  }
  const source = sourceFrom(args[0]);
  const currentContext = extractContext(input);
  if (currentContext && source.activeContextObject && source.activeContextObject !== currentContext) {
    const handoffId = `ho_${randomUUID()}`;
    source.handoffRequests.set(handoffId, {
      id: handoffId,
      sourceContext: source.activeContextObject,
      destinationToolId: tool.id,
      destinationToolName: tool.name,
      objectContext: currentContext,
      status: 'pending',
      createdAt: new Date(),
    });
    logger.error({ activeContext: source.activeContextObject, currentContext, toolId: tool.id, handoffId }, 'Cross-object handoff rejected');
    throw new CrossObjectHandoffError(source.activeContextObject, currentContext, tool.id, handoffId);
  }
  if (currentContext) {
    source.activeContextObject = currentContext;
  }
}

export function requestHandoff(destinationToolId: string, destinationToolName: string, objectContext: string): HandoffRequest;
export function requestHandoff(deps: ToolExecutorConfig | ToolExecutorState, destinationToolId: string, destinationToolName: string, objectContext: string): HandoffRequest;
export function requestHandoff(...args: unknown[]): HandoffRequest {
  let destinationToolId: string;
  let destinationToolName: string;
  let objectContext: string;
  if (isHandoffSource(args[0])) {
    destinationToolId = args[1] as string;
    destinationToolName = args[2] as string;
    objectContext = args[3] as string;
  } else {
    destinationToolId = args[0] as string;
    destinationToolName = args[1] as string;
    objectContext = args[2] as string;
  }
  const source = sourceFrom(args[0]);
  const id = `ho_${randomUUID()}`;
  const request: HandoffRequest = {
    id,
    sourceContext: source.activeContextObject || '',
    destinationToolId,
    destinationToolName,
    objectContext,
    status: 'pending',
    createdAt: new Date(),
  };
  source.handoffRequests.set(id, request);
  return request;
}

export function acceptHandoff(handoffId: string): boolean;
export function acceptHandoff(deps: ToolExecutorConfig | ToolExecutorState, handoffId: string): boolean;
export function acceptHandoff(...args: unknown[]): boolean {
  let handoffId: string;
  if (isHandoffSource(args[0])) {
    handoffId = args[1] as string;
  } else {
    handoffId = args[0] as string;
  }
  const source = sourceFrom(args[0]);
  const request = source.handoffRequests.get(handoffId);
  if (!request || request.status !== 'pending') return false;
  request.status = 'accepted';
  request.decision = 'accepted';
  request.decisionAt = new Date();
  source.activeContextObject = request.objectContext;
  return true;
}

export function rejectHandoff(handoffId: string): boolean;
export function rejectHandoff(deps: ToolExecutorConfig | ToolExecutorState, handoffId: string): boolean;
export function rejectHandoff(...args: unknown[]): boolean {
  let handoffId: string;
  if (isHandoffSource(args[0])) {
    handoffId = args[1] as string;
  } else {
    handoffId = args[0] as string;
  }
  const source = sourceFrom(args[0]);
  const request = source.handoffRequests.get(handoffId);
  if (!request || request.status !== 'pending') return false;
  request.status = 'rejected';
  request.decision = 'rejected';
  request.decisionAt = new Date();
  return true;
}

export function getHandoffRequest(handoffId: string): HandoffRequest | undefined;
export function getHandoffRequest(deps: ToolExecutorConfig | ToolExecutorState, handoffId: string): HandoffRequest | undefined;
export function getHandoffRequest(...args: unknown[]): HandoffRequest | undefined {
  let handoffId: string;
  if (isHandoffSource(args[0])) {
    handoffId = args[1] as string;
  } else {
    handoffId = args[0] as string;
  }
  const source = sourceFrom(args[0]);
  return source.handoffRequests.get(handoffId);
}

export function getHandoffRequests(): HandoffRequest[];
export function getHandoffRequests(deps: ToolExecutorConfig | ToolExecutorState): HandoffRequest[];
export function getHandoffRequests(...args: unknown[]): HandoffRequest[] {
  const source = sourceFrom(args[0]);
  return [...source.handoffRequests.values()];
}
