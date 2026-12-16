import type { PersistedTriggerRecord } from '../../adk/triggers';
import type { TriggerRecordStore } from '../TriggerRecordStore';
import type { ScheduledRunResult } from './types';
import logger from '../../utils/logger';

export interface LastFiredAtMap extends Map<string, Date> {}

export function buildLastFiredAtMap(records: PersistedTriggerRecord[]): Map<string, Date> {
  const map = new Map<string, Date>();
  for (const record of records) {
    if (record.lastFiredAt) {
      const key = record.recordType === 'mission-schedule'
        ? `mission:${record.id}`
        : `dynamic:${record.id}`;
      const lastFiredAt = new Date(record.lastFiredAt);
      if (!Number.isNaN(lastFiredAt.getTime())) map.set(key, lastFiredAt);
    }
  }
  return map;
}

export function initializeLastFiredAt(records: PersistedTriggerRecord[]): Map<string, Date> {
  return buildLastFiredAtMap(records);
}

export async function persistLastFiredAt(
  key: string,
  firedAt: Date,
  records: PersistedTriggerRecord[],
  store: TriggerRecordStore,
  now: () => Date,
): Promise<string | undefined> {
  const recordId = key.startsWith('dynamic:')
    ? key.slice('dynamic:'.length)
    : key.startsWith('mission:')
      ? key.slice('mission:'.length)
      : undefined;
  if (!recordId) return undefined;
  const index = records.findIndex((record) => record.id === recordId);
  if (index < 0) return undefined;

  const record = records[index]!;
  const updated: PersistedTriggerRecord = {
    ...record,
    lastFiredAt: firedAt.toISOString(),
    updatedAt: now().toISOString(),
  };
  try {
    await store.save(updated);
    records[index] = updated;
    return undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ key, error: message }, 'Failed to persist schedule fire checkpoint');
    return message;
  }
}

export function recordHistory(history: ScheduledRunResult[], results: ScheduledRunResult[]): void {
  if (results.length === 0) return;
  history.unshift(...results);
  if (history.length > 200) history.length = 200;
}
