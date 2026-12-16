/**
 * Event ID utilities — functions for computing event IDs from tool declarations.
 */

import type { Tool } from '../../types';
import { NAMESPACE_SEPARATOR, COMPLETION_EVENT_SUFFIX } from './constants';

function normalizeEmitEvent(value: unknown): string[] {
  const one = (entry: unknown): string[] =>
    typeof entry === 'string' && entry.trim() !== '' ? [entry.trim()] : [];
  return Array.isArray(value) ? value.flatMap(one) : one(value);
}

export function completionEventId(assistantId: string, skillId: string): string {
  const assistant = (assistantId || 'unassigned').trim().toLowerCase();
  return [assistant, skillId].join(NAMESPACE_SEPARATOR) + COMPLETION_EVENT_SUFFIX;
}

export function declaredEventIds(tool: Tool): string[] {
  const manifest = (tool.manifest as Record<string, unknown> | undefined) ?? {};
  return [
    ...normalizeEmitEvent(manifest.emitEvent),
    ...normalizeEmitEvent((tool as unknown as Record<string, unknown>).emitEvent),
  ];
}

export function hasDeclaredEvent(tool: Tool): boolean {
  return declaredEventIds(tool).length > 0;
}

export function emittedEventIds(tool: Tool, assistantId?: string): string[] {
  const declared = declaredEventIds(tool);
  return declared.length > 0 ? declared : [completionEventId(assistantId ?? '', tool.id)];
}

export function emittedEventId(tool: Tool, assistantId?: string): string {
  return emittedEventIds(tool, assistantId)[0]!;
}
