/**
 * Store write event utilities — functions for deriving events from store writes.
 */

import { NAMESPACE_SEPARATOR, INTERNAL_STORE_KEYS, COLLECTION_NOUNS } from './constants';
import type { StoreWrite, WriteOperation } from './types';

function keyToSegment(key: string): string {
  return String(key)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function storeWriteEventId(assistantId: string, write: StoreWrite): string {
  const assistant = (assistantId || 'unassigned').trim().toLowerCase();
  const key = String(write.key ?? '');
  const noun = COLLECTION_NOUNS[key] ?? COLLECTION_NOUNS[key.split('/')[0] ?? ''] ?? keyToSegment(key);
  return [assistant, noun, write.operation].filter(Boolean).join(NAMESPACE_SEPARATOR);
}

export function storeWriteEventIds(assistantId: string, writes: StoreWrite[] | undefined): string[] {
  if (!Array.isArray(writes)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const write of writes) {
    if (!write || typeof write.key !== 'string' || !write.key) continue;
    if (INTERNAL_STORE_KEYS.has(write.key)) continue;
    if (!['created', 'updated', 'deleted'].includes(write.operation)) continue;
    if (write.ok === false) continue;
    const id = storeWriteEventId(assistantId, write);
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export function failedStoreWrites(writes: StoreWrite[] | undefined): StoreWrite[] {
  if (!Array.isArray(writes)) return [];
  return writes.filter((write) => !!write && write.ok === false);
}

export function storeWriteFailureText(writes: StoreWrite[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const write of writes) {
    const line = `${write.key}: ${write.error || 'store write did not succeed'}`;
    if (seen.has(line)) continue;
    seen.add(line);
    parts.push(line);
  }
  return `store write failed (${parts.join('; ')})`;
}
