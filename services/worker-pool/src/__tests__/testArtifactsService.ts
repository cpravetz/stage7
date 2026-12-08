import { ArtifactsService } from '@stage7/artifacts';
import type { PersistenceDocument, PersistenceQuery } from '@stage7/artifacts';

function cosine(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (!normA || !normB) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function createTestArtifactsService(): ArtifactsService {
  const artifacts = new ArtifactsService();
  // The real store keys documents on the (tenantId, userId, collection, id)
  // tuple, so the same id can exist per tenant/owner. The double mirrors that.
  const docKey = (id: string, tenantId?: string): string => JSON.stringify([tenantId ?? '', id]);
  const documents = new Map<string, PersistenceDocument>();
  const vectorKey = (id: string): string => id;
  const vectors = new Map<string, { vector: number[]; id?: string; model?: string; dim?: number; contentHash?: string; collection?: string; filter?: Record<string, unknown>; tenantId?: string }>();
  jest.spyOn(artifacts, 'ready').mockResolvedValue();
  jest.spyOn(artifacts, 'createDocument').mockImplementation(async (input) => {
    const now = new Date();
    const document = { ...input, createdAt: now, updatedAt: now };
    documents.set(docKey(document.id, document.tenantId), document);
    return document;
  });
  jest.spyOn(artifacts, 'getDocument').mockImplementation(async (id, owner, tenantId) => {
    const doc = documents.get(docKey(id, tenantId));
    if (!doc) return undefined;
    // The owner is a filter, not a key segment: a read scoped to an owner sees
    // only a document owned by that owner.
    if (owner && doc.userId !== owner) return undefined;
    return doc;
  });
  jest.spyOn(artifacts, 'updateDocument').mockImplementation(async (id, updates, owner, tenantId) => {
    const key = docKey(id, tenantId);
    const existing = documents.get(key);
    if (!existing) return undefined;
    if (owner && existing.userId && existing.userId !== owner) return undefined;
    const updated = {
      ...existing,
      ...updates,
      id: existing.id,
      tenantId: existing.tenantId,
      userId: (updates as { userId?: string }).userId ?? existing.userId,
      updatedAt: new Date(),
    };
    documents.set(key, updated);
    return updated;
  });
  jest.spyOn(artifacts, 'deleteDocument').mockImplementation(async (id, owner, tenantId) => {
    const key = docKey(id, tenantId);
    const existing = documents.get(key);
    if (!existing) return false;
    if (owner && existing.userId && existing.userId !== owner) return false;
    documents.delete(key);
    return true;
  });
  jest.spyOn(artifacts, 'getVector').mockImplementation(async (id) => {
    for (const entry of vectors.values()) {
      if (entry.id === id) return { vector: entry.vector, ...entry };
    }
    return undefined;
  });
  jest.spyOn(artifacts, 'upsertVector').mockImplementation(async (id, vector, meta = {}) => {
    vectors.set(vectorKey(id), { id, vector, ...meta });
  });
  jest.spyOn(artifacts, 'deleteVector').mockImplementation(async (id) => {
    if (!vectors.has(id)) return false;
    vectors.delete(id);
    return true;
  });
  jest.spyOn(artifacts, 'searchVectors').mockImplementation(async (query) => {
    const results = [];
    for (const entry of vectors.values()) {
      if (query.tenantId && entry.tenantId !== query.tenantId) continue;
      if (query.model && entry.model !== query.model) continue;
      if (entry.collection && entry.collection !== query.collection) continue;
      const doc = entry.id ? await artifacts.getDocument(entry.id, query.userId, query.tenantId) : undefined;
      if (doc && (!query.filter || Object.entries(query.filter).every(([k, v]) => doc.data[k] === v))) {
        results.push({
          id: entry.id as string,
          score: cosine(query.query, entry.vector),
          document: doc,
        });
      }
    }
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, query.limit || 10);
  });
  jest.spyOn(artifacts, 'queryDocuments').mockImplementation(async (query: PersistenceQuery) => {
    let matches = Array.from(documents.values()).filter((doc) => doc.collection === query.collection);
    if (query.tenantId) matches = matches.filter((doc) => doc.tenantId === query.tenantId);
    if (query.userId) matches = matches.filter((doc) => doc.userId === query.userId);
    if (query.filter) {
      matches = matches.filter((doc) =>
        Object.entries(query.filter!).every(([key, value]) => doc.data[key] === value),
      );
    }
    const total = matches.length;
    const offset = query.offset || 0;
    const limit = query.limit || 10;
    return {
      documents: matches.slice(offset, offset + limit),
      total,
      hasMore: offset + limit < total,
    };
  });
  return artifacts;
}
