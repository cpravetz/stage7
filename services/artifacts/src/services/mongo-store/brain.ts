import { Collection } from 'mongodb';
import { BrainLogRecord, BrainPerformanceMetric } from '../../types';
import { MongoCollections } from './connection';
import { logger } from '@stage7/shared';

const MAX_BRAIN_LOG_ENTRIES = 200;

export async function listBrainLogs(
  collections: MongoCollections,
  limit = MAX_BRAIN_LOG_ENTRIES
): Promise<BrainLogRecord[]> {
  const entries = await collections.brainLogs.find({})
    .sort({ timestamp: -1, _id: -1 })
    .limit(limit)
    .toArray();
  return entries.map(({ _id, ...entry }) => entry as BrainLogRecord);
}

export async function appendBrainLog(
  collections: MongoCollections,
  entry: BrainLogRecord
): Promise<void> {
  await collections.brainLogs.insertOne(entry);
  const expired = await collections.brainLogs.find({}, { projection: { _id: 1 } })
    .sort({ timestamp: -1, _id: -1 })
    .skip(MAX_BRAIN_LOG_ENTRIES)
    .toArray();
  if (expired.length > 0) {
    await collections.brainLogs.deleteMany({ _id: { $in: expired.map(({ _id }) => _id) } });
  }
}

export async function saveBrainPerformanceMetric(
  collections: MongoCollections,
  metric: BrainPerformanceMetric
): Promise<void> {
  const id = JSON.stringify([metric.provider, metric.model]);
  await collections.brainPerformanceMetrics.replaceOne(
    { _id: id },
    { ...metric, _id: id },
    { upsert: true },
  );
}

export async function listBrainPerformanceMetrics(
  collections: MongoCollections
): Promise<BrainPerformanceMetric[]> {
  const metrics = await collections.brainPerformanceMetrics.find({}).toArray();
  return metrics.map(({ _id, ...metric }) => metric as BrainPerformanceMetric);
}

export async function clearBrainPerformanceMetrics(
  collections: MongoCollections
): Promise<void> {
  await collections.brainPerformanceMetrics.deleteMany({});
}
