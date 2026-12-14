/**
 * Completion event builders — functions for building completion events.
 */

import type { Tool } from '../../types';
import type { SkillEvent } from './types';
import { declaredEventIds, completionEventId } from './event-ids';

export function altersData(tool: Tool): boolean {
  return tool.confirmBeforeSend === true;
}

export function buildCompletionEvents(options: {
  tool: Tool;
  assistantId: string;
  executionId?: string;
  workspaceId?: string;
  data?: unknown;
  emittedAt: Date;
  derivedOnly?: boolean;
  ids?: string[];
  loop?: { origin?: string; depth?: number };
}): SkillEvent[] {
  const { tool } = options;
  const declared = options.derivedOnly ? [] : declaredEventIds(tool);
  const ids =
    !options.derivedOnly && options.ids !== undefined
      ? options.ids.length > 0
        ? options.ids
        : [completionEventId(options.assistantId, tool.id)]
      : declared.length > 0
      ? declared
      : [completionEventId(options.assistantId, tool.id)];

  return ids.map((id) => ({
    id,
    kind: declared.length > 0 ? ('declared' as const) : ('derived' as const),
    status: 'completed' as const,
    assistantId: options.assistantId,
    skillId: tool.id,
    skillName: tool.name,
    ...(options.executionId ? { executionId: options.executionId } : {}),
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(options.loop?.origin ? { origin: options.loop.origin } : {}),
    ...(options.loop?.depth !== undefined ? { depth: options.loop.depth } : {}),
    emittedAt: options.emittedAt.toISOString(),
    ...(options.data !== undefined ? { data: options.data } : {}),
  }));
}
