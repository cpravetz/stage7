/**
 * Outcome event builders — functions for building failed/aborted events.
 */

import type { Tool } from '../../types';
import type { SkillEvent, RunStatus } from './types';
import { NAMESPACE_SEPARATOR } from './constants';

export function outcomeEventId(assistantId: string, skillId: string, status: Exclude<RunStatus, 'completed'>): string {
  const assistant = (assistantId || 'unassigned').trim().toLowerCase();
  return [assistant, skillId, status].join(NAMESPACE_SEPARATOR);
}

export function buildOutcomeEvent(options: {
  tool: Tool;
  assistantId: string;
  status: Exclude<RunStatus, 'completed'>;
  error: string;
  executionId?: string;
  workspaceId?: string;
  emittedAt: Date;
  loop?: { origin?: string; depth?: number };
}): SkillEvent {
  const { tool } = options;
  return {
    id: outcomeEventId(options.assistantId, tool.id, options.status),
    kind: 'derived',
    status: options.status,
    assistantId: options.assistantId,
    skillId: tool.id,
    skillName: tool.name,
    ...(options.executionId ? { executionId: options.executionId } : {}),
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(options.loop?.origin ? { origin: options.loop.origin } : {}),
    ...(options.loop?.depth !== undefined ? { depth: options.loop.depth } : {}),
    emittedAt: options.emittedAt.toISOString(),
    error: options.error,
  };
}
