/**
 * Announced event utilities — functions for narrowing declared events to actual outcomes.
 */

import type { Tool } from '../../types';
import type { StoreWrite } from './types';
import { declaredEventIds } from './event-ids';
import { storeWriteEventIds } from './store-writes';
import { handlerResult } from './skill-output';

function normalizeEmitEvent(value: unknown): string[] {
  const one = (entry: unknown): string[] =>
    typeof entry === 'string' && entry.trim() !== '' ? [entry.trim()] : [];
  return Array.isArray(value) ? value.flatMap(one) : one(value);
}

export function announcedEventIds(
  tool: Tool,
  assistantId: string,
  output: unknown,
  writes?: StoreWrite[],
): { ids: string[]; rejected: string[] } {
  const declared = declaredEventIds(tool);
  const result = handlerResult(output);
  const reportedRaw = result?.emittedEvents ?? (output as Record<string, unknown> | undefined)?.emittedEvents;
  const reported = normalizeEmitEvent(reportedRaw);

  if (declared.length === 0) {
    const derived = storeWriteEventIds(assistantId, writes);
    if (derived.length === 0) return { ids: reported, rejected: [] };
    return { ids: [...new Set([...reported, ...derived])], rejected: [] };
  }
  if (reportedRaw === undefined) return { ids: declared, rejected: [] };

  const accepted = reported.filter((id) => declared.includes(id));
  return { ids: accepted, rejected: reported.filter((id) => !declared.includes(id)) };
}

export function isDryRun(input: Record<string, unknown> | undefined, output: unknown): boolean {
  if (input?.dryRun === true) return true;
  const envelope = typeof output === 'object' && output !== null ? (output as Record<string, unknown>) : undefined;
  const result = handlerResult(output) ?? envelope;
  if (result?.dryRun === true) return true;
  const status = result?.status;
  return typeof status === 'string' && status.trim().toLowerCase() === 'dry-run';
}
