import { Collection } from 'mongodb';
import { VectorSearchQuery, VectorSearchResult, VectorUpsertMeta, PersistenceDocument } from '../../types';
import { MongoCollections } from './connection';
import {
  checkedVectorId,
  checkedFiniteVector,
  checkedVectorMeta,
  cosineSimilarity,
  matchesFilter,
  buildDocumentQuery,
} from './serialization';
import { logger } from '@stage7/shared';

export async function searchVectors(
  collections: MongoCollections,
  query: VectorSearchQuery
): Promise<VectorSearchResult[]> {
  const queryVector = checkedFiniteVector(query.query);
  const filter: Record<string, unknown> = {};
  if (query.tenantId) filter.tenantId = query.tenantId;
  if (query.userId) filter.userId = query.userId;

  const vectors = await collections.vectors.find(filter).toArray();

  const results: VectorSearchResult[] = [];

  for (const entry of vectors) {
    if (query.model && entry.model !== query.model) continue;
    if (entry.collection && entry.collection !== query.collection) continue;
    const score = cosineSimilarity(queryVector, entry.vector);
    if (score >= (query.minScore || 0)) {
      const doc = await getDocumentById(collections, entry._id, query.userId, query.tenantId);
      if (doc && (!query.filter || matchesFilter(doc, query.filter))) {
        results.push({
          id: entry._id,
          score,
          document: doc,
        });
      }
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, query.limit || 10);
}

export async function upsertVector(
  collections: MongoCollections,
  id: string,
  vector: number[],
  meta: VectorUpsertMeta = {}
): Promise<void> {
  const safeId = checkedVectorId(id);
  const safeVector = checkedFiniteVector(vector);
  const safeMeta = checkedVectorMeta(meta);
  const doc = { _id: safeId, vector: safeVector, ...safeMeta };
  await collections.vectors.replaceOne({ _id: safeId }, doc, { upsert: true });
}

export async function getVector(
  collections: MongoCollections,
  id: string
): Promise<(VectorUpsertMeta & { vector: number[] }) | undefined> {
  const safeId = checkedVectorId(id);
  const entry = await collections.vectors.findOne({ _id: safeId });
  if (!entry) return undefined;
  const { _id, vector, ...meta } = entry;
  return { vector, ...meta };
}

export async function deleteVector(
  collections: MongoCollections,
  id: string
): Promise<boolean> {
  const safeId = checkedVectorId(id);
  const result = await collections.vectors.deleteOne({ _id: safeId });
  return result.deletedCount > 0;
}

async function getDocumentById(
  collections: MongoCollections,
  id: string,
  userId?: string,
  tenantId?: string
): Promise<PersistenceDocument | undefined> {
  const { getDocument } = await import('./documents');
  return getDocument(collections, id, userId, tenantId);
}
