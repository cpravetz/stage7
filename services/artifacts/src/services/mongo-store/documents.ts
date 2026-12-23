import { Collection } from 'mongodb';
import { PersistenceDocument, PersistenceQuery, PersistenceResult } from '../../types';
import { MongoCollections } from './connection';
import { idQuery, checkedVectorId, VECTOR_ID_PATTERN } from './serialization';
import { logger } from '@stage7/shared';

export async function createDocument(
  collections: MongoCollections,
  doc: Omit<PersistenceDocument, 'createdAt' | 'updatedAt'>
): Promise<PersistenceDocument> {
  const now = new Date();
  const key = {
    tenantId: doc.tenantId,
    userId: doc.userId ?? null,
    collection: doc.collection,
    id: doc.id,
  } as Record<string, unknown>;
  const existing = await collections.documents.findOne(key as any);
  const document: PersistenceDocument = {
    ...doc,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await collections.documents.replaceOne(key as any, document, { upsert: true });
  logger.debug({ documentId: document.id, collection: document.collection }, 'Document created');
  return document;
}

export async function getDocument(
  collections: MongoCollections,
  id: string,
  owner?: string,
  tenantId?: string
): Promise<PersistenceDocument | undefined> {
  const result = await collections.documents.findOne(idQuery(id, tenantId, owner) as any);
  return result ?? undefined;
}

export async function updateDocument(
  collections: MongoCollections,
  id: string,
  updates: Partial<PersistenceDocument>,
  owner?: string,
  tenantId?: string
): Promise<PersistenceDocument | undefined> {
  const existing = await collections.documents.findOne(idQuery(id, tenantId, owner) as any);
  if (!existing) return undefined;

  const updated: PersistenceDocument = {
    ...existing,
    ...updates,
    id: existing.id,
    tenantId: existing.tenantId,
    userId: existing.userId,
    updatedAt: new Date(),
  };
  await collections.documents.replaceOne(idQuery(id, tenantId, owner) as any, updated);
  logger.debug({ documentId: id }, 'Document updated');
  return updated;
}

export async function deleteDocument(
  collections: MongoCollections,
  id: string,
  owner?: string,
  tenantId?: string
): Promise<boolean> {
  const result = await collections.documents.deleteOne(idQuery(id, tenantId, owner) as any);
  if (result.deletedCount > 0) {
    // Vector rows exist only for vector-eligible ids; an id outside the
    // pattern (e.g. the `haux/connection` settings doc) has none to clean up,
    // and treating that as an error failed the whole delete after the fact.
    if (VECTOR_ID_PATTERN.test(id)) {
      await collections.vectors.deleteOne({ _id: checkedVectorId(id) } as any);
    }
    logger.debug({ documentId: id }, 'Document deleted');
  }
  return result.deletedCount > 0;
}

export async function queryDocuments(
  collections: MongoCollections,
  query: PersistenceQuery
): Promise<PersistenceResult> {
  const mongoQuery: Record<string, unknown> = { collection: query.collection };

  if (query.tenantId) {
    mongoQuery.tenantId = query.tenantId;
  }

  if (query.userId) {
    mongoQuery.userId = query.userId;
  }

  if (query.filter) {
    for (const [key, value] of Object.entries(query.filter)) {
      mongoQuery[`data.${key}`] = value;
    }
  }

  const total = await collections.documents.countDocuments(mongoQuery);

  let cursor = collections.documents.find(mongoQuery);

  if (query.sort) {
    const [field, direction] = Object.entries(query.sort)[0];
    cursor = cursor.sort({ [`data.${field}`]: direction === -1 ? -1 : 1, id: 1 } as any);
  }

  const offset = query.offset || 0;
  const limit = query.limit || 10;

  cursor = cursor.skip(offset).limit(limit);

  const documents = await cursor.toArray();

  return {
    documents,
    total,
    hasMore: offset + limit < total,
  };
}
