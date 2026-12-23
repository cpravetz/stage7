import { Collection, ObjectId } from 'mongodb';
import { createHash } from 'node:crypto';
import {
  PersistenceDocument,
  VectorUpsertMeta,
  VectorSearchQuery,
} from '../../types';
import { stripMongoId } from '@stage7/shared';

export const VECTOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const MAX_VECTOR_DIM = 4096;

export function checkedVectorId(id: unknown): string {
  if (typeof id !== 'string' || !VECTOR_ID_PATTERN.test(id)) {
    throw new Error('Invalid vector id');
  }
  return id;
}

export function checkedFiniteVector(vector: unknown): number[] {
  if (!Array.isArray(vector) || vector.length === 0 || vector.length > MAX_VECTOR_DIM) {
    throw new Error(`Invalid vector: expected 1..${MAX_VECTOR_DIM} finite numbers`);
  }
  const out: number[] = [];
  for (const n of vector) {
    if (typeof n !== 'number' || !Number.isFinite(n)) {
      throw new Error(`Invalid vector: expected 1..${MAX_VECTOR_DIM} finite numbers`);
    }
    out.push(n);
  }
  return out;
}

export function checkedVectorMeta(meta: VectorUpsertMeta | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!meta) return out;
  if (typeof meta.model === 'string') out.model = meta.model;
  if (typeof meta.contentHash === 'string') out.contentHash = meta.contentHash;
  if (typeof meta.collection === 'string') out.collection = meta.collection;
  if (typeof meta.dim === 'number' && Number.isInteger(meta.dim)) out.dim = meta.dim;
  if (typeof meta.tenantId === 'string' && meta.tenantId.trim()) out.tenantId = meta.tenantId.trim();
  if (typeof meta.userId === 'string' && meta.userId.trim()) out.userId = meta.userId.trim();
  if (meta.filter && typeof meta.filter === 'object' && !Array.isArray(meta.filter)) {
    const filter: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(meta.filter)) {
      if (typeof key === 'string' && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null)) {
        filter[key] = value;
      }
    }
    out.filter = filter;
  }
  return out;
}

export type VectorDoc = { _id: string; vector: number[] } & VectorUpsertMeta;

export function idQuery(id: string, tenantId?: string, owner?: string): Record<string, unknown> {
  const query: Record<string, unknown> = { id };
  if (tenantId) query.tenantId = tenantId;
  if (owner) query.userId = owner;
  return query;
}

export type StoredBrainLogRecord = { _id?: ObjectId } & Record<string, unknown>;
export type StoredBrainPerformanceMetric = { _id?: string } & Record<string, unknown>;

export function ownerFilter(owner: string): Record<string, unknown> {
  return { createdBy: { $in: [owner, null] } };
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  const dim = Math.min(a.length, b.length, MAX_VECTOR_DIM);
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < dim; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function matchesFilter(doc: PersistenceDocument, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, value]) => {
    const docValue = (doc.data as any)?.[key];
    return JSON.stringify(docValue) === JSON.stringify(value);
  });
}

export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${key}:${stableStringify((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return String(value);
}

export function missionEventFingerprint(missionId: string, event: any): string {
  const data = event && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : {};
  const content = {
    message: data.message,
    content: data.content,
    question: data.question,
    response: data.response,
    error: data.error,
    reason: data.reason,
    output: data.output,
  };
  const payload = [
    missionId,
    String(event.type || ''),
    String(data.phaseId || ''),
    String(data.taskId || ''),
    String(data.correlationId || ''),
    stableStringify(content),
  ].join('|');
  return createHash('sha256').update(payload).digest('hex');
}

export function buildDocumentQuery(query: VectorSearchQuery): Record<string, unknown> {
  const mongoQuery: Record<string, unknown> = { collection: query.collection };
  if (query.tenantId) mongoQuery.tenantId = query.tenantId;
  if (query.userId) mongoQuery.userId = query.userId;
  if (query.filter) {
    for (const [key, value] of Object.entries(query.filter)) {
      mongoQuery[`data.${key}`] = value;
    }
  }
  return mongoQuery;
}

export { stripMongoId };
