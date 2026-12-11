import { ArtifactsService } from '@stage7/artifacts';
import {
  AssistantKnowledgeEntry,
  StoredKnowledgeEntry,
  EmbeddingsClient,
  EmbeddingResult,
  embeddableContentHash,
  logger,
  SYSTEM_TENANT_ID,
} from '@stage7/shared';
import type { KnowledgeEntryWithMeta } from './knowledgeBudget';

const COLLECTION = 'knowledge';

/** Tenant of the deployment-scoped knowledge written by services and seeding (single source: @stage7/shared). */
const SYSTEM_TENANT = SYSTEM_TENANT_ID;

/**
 * The tenant/owner a knowledge operation is scoped to.
 *
 * Multi-tenancy: every read and write is filtered by the caller's tenant, so one
 * tenant never retrieves or edits another's knowledge. Ownership is recorded so
 * an operator's acquired entries are attributable; `owner` is undefined for
 * service writers (boot seeding, distillation) and for the deployment scope.
 */
export interface KnowledgeScope {
  tenantId: string;
  owner?: string;
}

/**
 * Knowledge store, backed by the artifacts service `documents` collection.
 *
 * This is the single runtime home for assistant knowledge. Entries are read
 * when an assistant executes so that the store is on the critical path for
 * every model call, rather than being a write-only side channel.
 *
 * Scope determines who receives an entry: `assistant` entries go to their owner
 * only, `shared` entries go to every assistant and agent **inside the same
 * tenant**. Scoping is by tenantId on every query, so the cross-tenant
 * "shared" meaning is deliberately not global.
 */
export class KnowledgeService {
  constructor(
    private artifacts: ArtifactsService,
    private embeddings = new EmbeddingsClient(),
  ) {}

  /**
   * Writes an entry, replacing any existing entry with the same id.
   * Idempotent, so it is safe to call on every startup.
   *
   * Acquired knowledge is protected: an `authored` entry never silently
   * overwrites an existing `acquired` entry of the same id, because that would
   * discard knowledge learned at runtime and cannot be recovered from a file.
   */
  async publish(
    entry: StoredKnowledgeEntry,
    tenantId = SYSTEM_TENANT,
    owner?: string,
  ): Promise<StoredKnowledgeEntry> {
    // The backing store must be settled first, or the write lands in the
    // in-memory store and is discarded when Mongo replaces it.
    await this.artifacts.ready();

    const existing = await this.artifacts.getDocument(entry.id, undefined, tenantId);
    const previous = existing?.data as unknown as StoredKnowledgeEntry | undefined;

    if (previous && previous.origin === 'acquired' && entry.origin !== 'acquired') {
      logger.error(
        { knowledgeId: entry.id, existingOrigin: previous.origin, incomingOrigin: entry.origin },
        'Refusing to overwrite acquired knowledge with authored content; choose a different id',
      );
      return previous;
    }

    if (existing) {
      // A scoped writer may only replace its own entry (or an ownerless
      // deployment entry); an entry owned by another user is left untouched.
      if (owner && existing.userId && existing.userId !== owner) {
        logger.warn(
          { knowledgeId: entry.id, tenantId, owner },
          'Refusing to overwrite knowledge owned by another user',
        );
        return previous as StoredKnowledgeEntry;
      }
      const updated = await this.artifacts.updateDocument(
        entry.id,
        {
          tenantId,
          collection: COLLECTION,
          ...(owner && !existing.userId ? { userId: owner } : {}),
          data: { ...entry },
        },
        undefined,
        tenantId,
      );
      logger.debug({ knowledgeId: entry.id, scope: entry.scope }, 'Knowledge entry updated');
      this.syncVectorForEntry(entry, tenantId);
      return (updated?.data as unknown as StoredKnowledgeEntry);
    }

    await this.artifacts.createDocument({
      id: entry.id,
      tenantId,
      collection: COLLECTION,
      ...(owner ? { userId: owner } : {}),
      data: { ...entry },
    });
    logger.debug({ knowledgeId: entry.id, scope: entry.scope }, 'Knowledge entry published');
    this.syncVectorForEntry(entry, tenantId);
    return entry;
  }

  /**
   * Embeds the entry and upserts its vector, without ever blocking or failing
   * the publish that triggered it. An unchanged contentHash skips the embed
   * entirely — that is what makes the idempotent boot sync free. Best-effort:
   * a failure leaves the entry lexical-only.
   */
  private syncVectorForEntry(entry: StoredKnowledgeEntry, tenantId: string): void {
    void (async () => {
      try {
        const contentHash = embeddableContentHash([entry.title, entry.content]);
        const existing = await this.artifacts.getVector(entry.id);
        if (existing?.contentHash === contentHash && existing.model && existing.tenantId === tenantId) return;

        const result = await this.embeddings.embed([`${entry.title}\n${entry.content}`]);
        if (!result) return; // no embedding model available — lexical-only

        await this.artifacts.upsertVector(entry.id, result.vectors[0], {
          model: result.model,
          dim: result.dim,
          contentHash,
          collection: COLLECTION,
          tenantId,
          filter: { scope: entry.scope, assistantId: entry.assistantId ?? null },
        });
      } catch (err) {
        logger.warn({ knowledgeId: entry.id, err }, 'Knowledge vector sync failed; entry remains lexical-only');
      }
    })();
  }

  /**
   * Everything `assistantId` should be told, with store timestamps for
   * recency ranking. Own entries come first, then shared ones.
   */
  async listForAssistantWithMeta(assistantId: string, tenantId = SYSTEM_TENANT): Promise<KnowledgeEntryWithMeta[]> {
    await this.artifacts.ready();
    const { documents } = await this.artifacts.queryDocuments({
      collection: COLLECTION,
      tenantId,
      filter: { scope: 'shared' },
      limit: 500,
    });

    const own = await this.artifacts.queryDocuments({
      collection: COLLECTION,
      tenantId,
      filter: { scope: 'assistant', assistantId },
      limit: 500,
    });

    return [...own.documents, ...documents].map((d) => ({
      entry: d.data as unknown as StoredKnowledgeEntry,
      updatedAt: d.updatedAt ? new Date(d.updatedAt).getTime() : 0,
    }));
  }

  /**
   * Everything `assistantId` should be told: its own entries plus shared ones,
   * inside the assistant's tenant. Shared entries are included for every
   * assistant in the same tenant only — never across a tenant boundary.
   */
  async listForAssistant(assistantId: string, tenantId = SYSTEM_TENANT): Promise<StoredKnowledgeEntry[]> {
    const records = await this.listForAssistantWithMeta(assistantId, tenantId);
    return records.map((r) => r.entry);
  }

  /** All entries in one tenant's store, for inspection by operators and the Canvas UI. */
  async listAll(tenantId = SYSTEM_TENANT): Promise<StoredKnowledgeEntry[]> {
    await this.artifacts.ready();
    const { documents } = await this.artifacts.queryDocuments({
      collection: COLLECTION,
      tenantId,
      limit: 1000,
      sort: { title: 1 },
    });
    return documents.map((d) => d.data as unknown as StoredKnowledgeEntry);
  }

  /** Entries owned by one assistant. Shared entries are excluded. */
  async listOwnedByAssistant(assistantId: string, tenantId = SYSTEM_TENANT): Promise<StoredKnowledgeEntry[]> {
    await this.artifacts.ready();
    const { documents } = await this.artifacts.queryDocuments({
      collection: COLLECTION,
      tenantId,
      filter: { scope: 'assistant', assistantId },
      limit: 500,
    });
    return documents.map((d) => d.data as unknown as StoredKnowledgeEntry);
  }

  /**
   * Sets an assistant's authored knowledge to exactly `entries`.
   *
   * Only entries this assistant owns *and* that are `origin: 'authored'` are
   * reconciled. Acquired knowledge is never deleted or replaced here: it is not
   * reproducible from a file, and the callers of this method (the startup file
   * sync and the configuration UI) only ever supply the authored set. Without
   * that restriction, saving an assistant in the configuration UI would
   * silently destroy everything it had learned, because the UI submits only the
   * authored entries it knows about.
   */
  async replaceAssistantKnowledge(
    assistantId: string,
    entries: AssistantKnowledgeEntry[],
    tenantId = SYSTEM_TENANT,
    owner?: string,
  ): Promise<number> {
    await this.artifacts.ready();

    const existing = await this.listOwnedByAssistant(assistantId, tenantId);
    const keep = new Set(entries.map((e) => e.id));
    for (const stale of existing) {
      if (stale.origin === 'acquired') continue;
      if (!keep.has(stale.id)) {
        await this.artifacts.deleteDocument(stale.id, undefined, tenantId);
        await this.artifacts.deleteVector(stale.id).catch(() => undefined);
        logger.info({ knowledgeId: stale.id, assistantId }, 'Removed assistant knowledge entry');
      }
    }

    for (const entry of entries) {
      await this.publish({
        ...entry,
        assistantId,
        scope: 'assistant',
        origin: 'authored',
      }, tenantId, owner);
    }
    return entries.length;
  }

  /**
   * Substring search over stored knowledge. Returns at most `limit` entries.
   * Matches on title, content, tags, and domain. The search is tenant-scoped:
   * the caller's own tenant plus the deployment-shared system tenant, whose
   * entries (boot-seeded assistant knowledge) are visible to every tenant.
   */
  async search(query: string, assistantId?: string, limit = 10, tenantId = SYSTEM_TENANT): Promise<StoredKnowledgeEntry[]> {
    await this.artifacts.ready();
    const tenants = tenantId === SYSTEM_TENANT ? [tenantId] : [tenantId, SYSTEM_TENANT];
    const merged = new Map<string, StoredKnowledgeEntry>();
    for (const scopeTenant of tenants) {
      const scoped = assistantId
        ? await this.listForAssistant(assistantId, scopeTenant)
        : await this.listAll(scopeTenant);
      for (const entry of scoped) {
        if (!merged.has(entry.id)) merged.set(entry.id, entry);
      }
    }
    const all = Array.from(merged.values());
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return all.slice(0, limit);

    return all
      .filter((entry) => {
        const haystack = [entry.title, entry.content, entry.domain, ...(entry.tags ?? [])]
          .filter((v): v is string => typeof v === 'string')
          .join(' ')
          .toLowerCase();
        return terms.some((term) => haystack.includes(term));
      })
      .slice(0, limit);
  }

  async remove(id: string, tenantId = SYSTEM_TENANT, owner?: string): Promise<boolean> {
    await this.artifacts.ready();
    // deleteDocument also removes the vector row; the explicit delete covers a
    // vector that outlived its document.
    const removed = await this.artifacts.deleteDocument(id, owner, tenantId);
    if (!removed) return false;
    await this.artifacts.deleteVector(id).catch(() => undefined);
    return true;
  }

  /**
   * Embeds one text via brain. Null means no embedding model is configured or
   * the call failed — callers continue on the lexical-only path. Never throws:
   * an embedding failure must not block an assistant execution.
   */
  async embedQuery(text: string): Promise<EmbeddingResult | null> {
    try {
      return await this.embeddings.embed([text]);
    } catch (err) {
      logger.warn({ err }, 'Knowledge embedding failed; continuing lexical-only');
      return null;
    }
  }

  /**
   * Cosine scores for the knowledge collection: id → similarity, best first
   * when sorted. Only vectors stored under the same embedding `model` are
   * searched, so mixed-model stores degrade to fewer matches, not garbage.
   */
  async semanticScores(query: number[], model: string, limit = 50, tenantId = SYSTEM_TENANT): Promise<Map<string, number>> {
    await this.artifacts.ready();
    const results = await this.artifacts.searchVectors({
      collection: COLLECTION,
      query,
      model,
      tenantId,
      limit,
    });
    return new Map(results.map((r) => [r.id, r.score]));
  }
}
