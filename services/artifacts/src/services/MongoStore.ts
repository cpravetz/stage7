import { Collection, ObjectId, MongoClientOptions } from 'mongodb';
import { createHash } from 'node:crypto';
import {
  PersistenceDocument,
  PersistenceQuery,
  PersistenceResult,
  BrainLogRecord,
  BrainPerformanceMetric,
  VectorSearchQuery,
  VectorSearchResult,
  VectorUpsertMeta,
  MissionState,
  MissionRecoveryLease,
  AgentState,
  AgentExecutionCheckpoint,
} from '../types';
import { AssistantDefinition, AssistantTemplate, AssistantRuntimeConfig, MongoBaseStore, stripMongoId, ConnectMongoOptions } from '@stage7/shared';
import { logger } from '@stage7/shared';
import { preserveCompletedMissionTaskResults } from './missionPlanPersistence';

// Bounded so an unreachable Mongo fails in seconds rather than the driver's
// 30s default per attempt. Callers retry and then refuse to start.
const MONGO_SERVER_SELECTION_TIMEOUT_MS = Number(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS) || 5000;
const MAX_BRAIN_LOG_ENTRIES = 200;
// Two appendMissionEvent calls with the same logical fingerprint within this
// window are coalesced into the first persisted event. A retry or resume that
// re-emits an identical milestone therefore does not duplicate the feed.
const EVENT_DEDUP_WINDOW_MS = 10 * 60 * 1000;

// Vector ids and metadata arrive from HTTP URL params and body fields — a
// claim, not a fact. Each guard below re-derives a primitive-checked value
// and callers must use the RETURN value, so only type-guarded data reaches a
// Mongo query document; the store enforces this itself so in-process callers
// cannot bypass it.
const VECTOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// Upper bound on embedding dimensions. Caps the cosine loop's iteration
// count; real embedding models are far below this.
export const MAX_VECTOR_DIM = 4096;

function checkedVectorId(id: unknown): string {
  if (typeof id !== 'string' || !VECTOR_ID_PATTERN.test(id)) {
    throw new Error('Invalid vector id');
  }
  return id;
}

function checkedFiniteVector(vector: unknown): number[] {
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

/** Rebuilds vector metadata with fixed keys and primitive-checked values only. */
function checkedVectorMeta(meta: VectorUpsertMeta | undefined): Record<string, unknown> {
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

type VectorDoc = { _id: string; vector: number[] } & VectorUpsertMeta;

/**
 * A document lookup scoped to its owner when the caller carries one (OD-25 D2)
 * and to its tenant when the caller carries one. `owner === undefined` is the
 * ownerless legacy path and applies no owner filter; `tenantId === undefined` is
 * the service-to-service path and applies no tenant filter.
 */
function idQuery(id: string, tenantId?: string, owner?: string): Record<string, unknown> {
  const query: Record<string, unknown> = { id };
  if (tenantId) query.tenantId = tenantId;
  if (owner) query.userId = owner;
  return query;
}

type StoredBrainLogRecord = BrainLogRecord & { _id?: ObjectId };
type StoredBrainPerformanceMetric = BrainPerformanceMetric & { _id?: string };

export class MongoStore extends MongoBaseStore {
  protected readonly storeName = 'MongoStore';

  protected override connectOptions(): ConnectMongoOptions {
    return {
      clientOptions: { serverSelectionTimeoutMS: MONGO_SERVER_SELECTION_TIMEOUT_MS },
      connectTimeoutMs: null,
    };
  }

  private documents!: Collection<PersistenceDocument>;
  private brainLogs!: Collection<StoredBrainLogRecord>;
  private brainPerformanceMetrics!: Collection<StoredBrainPerformanceMetric>;
  private missions!: Collection<MissionState & { _id?: string }>;
  private missionRecoveryLeases!: Collection<MissionRecoveryLease & { _id?: string }>;
  private agents!: Collection<AgentState & { _id?: string }>;
  private executionCheckpoints!: Collection<AgentExecutionCheckpoint & { _id?: string }>;
  private vectors!: Collection<VectorDoc>;
  private assistants!: Collection<AssistantDefinition & { _id?: string }>;
  private assistantRuntimes!: Collection<AssistantRuntimeConfig & { _id?: string }>;
  private assistantTemplates!: Collection<AssistantTemplate & { _id?: string }>;
  private missionPlans!: Collection<{ missionId: string; plan: any }>;
  private missionPhases!: Collection<any>;
  private missionTasks!: Collection<any>;
  private missionEvents!: Collection<any>;

  protected async initialize(): Promise<void> {
    const db = this.db!;

    this.documents = db.collection<PersistenceDocument>('documents');
    this.brainLogs = db.collection<StoredBrainLogRecord>('brainLogs');
    this.brainPerformanceMetrics = db.collection<StoredBrainPerformanceMetric>('brainPerformanceMetrics');
    this.missions = db.collection<MissionState & { _id?: string }>('missions');
    this.missionRecoveryLeases = db.collection<MissionRecoveryLease & { _id?: string }>('missionRecoveryLeases');
    this.agents = db.collection<AgentState & { _id?: string }>('agents');
    this.executionCheckpoints = db.collection<AgentExecutionCheckpoint & { _id?: string }>('executionCheckpoints');
    this.vectors = db.collection<VectorDoc>('vectors');
    this.assistants = db.collection<AssistantDefinition & { _id?: string }>('assistants');
    this.assistantRuntimes = db.collection<AssistantRuntimeConfig & { _id?: string }>('assistantRuntimes');
    this.assistantTemplates = db.collection<AssistantTemplate & { _id?: string }>('assistantTemplates');
    this.missionPlans = db.collection<{ missionId: string; plan: any }>('missionPlans');
    this.missionPhases = db.collection<any>('missionPhases');
    this.missionTasks = db.collection<any>('missionTasks');
    this.missionEvents = db.collection<any>('missionEvents');

    // User-scoped uniqueness (OD-25 D2): the same key may exist once per user,
    // so the unique index moves from the bare id to the tenant/user-scoped key.
    // The old { id: 1 } unique index is dropped by name — it never allowed
    // duplicate ids, so dropping it cannot admit duplicates the compound index
    // would then miss (legacy documents carry userId: null, still one row each).
    await this.documents.dropIndex('id_1').catch(() => undefined);
    await this.documents.createIndex({ tenantId: 1, userId: 1, collection: 1, id: 1 }, { unique: true });
    await this.brainLogs.createIndex({ timestamp: -1, _id: -1 });
    await this.missions.createIndex({ missionId: 1 }, { unique: true });
    await this.missionRecoveryLeases.createIndex({ missionId: 1 }, { unique: true });
    await this.agents.createIndex({ agentId: 1 }, { unique: true });
    await this.executionCheckpoints.createIndex({ agentId: 1, taskId: 1 }, { unique: true });
    await this.assistants.createIndex({ id: 1 }, { unique: true });
    await this.assistantTemplates.createIndex({ id: 1 }, { unique: true });
    await this.missionPlans.createIndex({ missionId: 1 }, { unique: true });
    await this.missionPhases.createIndex({ missionId: 1, id: 1 }, { unique: true });
    await this.missionTasks.createIndex({ missionId: 1, taskId: 1 }, { unique: true });
    await this.missionEvents.createIndex({ missionId: 1, timestamp: 1 });
    await this.missionEvents.createIndex({ missionId: 1, fingerprint: 1, timestamp: 1 });

    logger.info({ uri: this.settings!.uri, db: this.settings!.dbName }, 'MongoStore connected');
  }

  async createDocument(doc: Omit<PersistenceDocument, 'createdAt' | 'updatedAt'>): Promise<PersistenceDocument> {
    const now = new Date();
    // A document written with an explicit id is a save, not a one-off insert.
    // Settings such as llm-config are written repeatedly under the same id,
    // and an insert would fail with a duplicate key error and silently drop
    // every change after the first one. The in-memory store already behaves
    // this way, so both stores now agree. The upsert is keyed on the full
    // tenant/user/collection/id tuple so one tenant's write can never replace
    // another tenant's document that happens to share an id.
    const key = {
      tenantId: doc.tenantId,
      userId: doc.userId ?? null,
      collection: doc.collection,
      id: doc.id,
    } as Record<string, unknown>;
    const existing = await this.documents.findOne(key as any);
    const document: PersistenceDocument = {
      ...doc,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await this.documents.replaceOne(key as any, document, { upsert: true });
    logger.debug({ documentId: document.id, collection: document.collection }, 'Document created');
    return document;
  }

  async getDocument(id: string, owner?: string, tenantId?: string): Promise<PersistenceDocument | undefined> {
    // A user-scoped read (OD-25 D2) filters on the owner, so an id guessed or
    // replayed from another user's session finds nothing. A tenant-scoped read
    // just as strictly filters on the tenant. Ownerless/tenantless callers —
    // service-to-service consumers — keep the plain id lookup.
    const result = await this.documents.findOne(idQuery(id, tenantId, owner) as any);
    return result ?? undefined;
  }

  async updateDocument(id: string, updates: Partial<PersistenceDocument>, owner?: string, tenantId?: string): Promise<PersistenceDocument | undefined> {
    const existing = await this.documents.findOne(idQuery(id, tenantId, owner) as any);
    if (!existing) return undefined;

    const updated: PersistenceDocument = {
      ...existing,
      ...updates,
      id: existing.id,
      // Ownership and tenancy are set at creation and never moved by an update.
      tenantId: existing.tenantId,
      userId: existing.userId,
      updatedAt: new Date(),
    };
    await this.documents.replaceOne(idQuery(id, tenantId, owner) as any, updated);
    logger.debug({ documentId: id }, 'Document updated');
    return updated;
  }

  async deleteDocument(id: string, owner?: string, tenantId?: string): Promise<boolean> {
    const result = await this.documents.deleteOne(idQuery(id, tenantId, owner) as any);
    // A vector is only removed when its source document was really deleted in
    // this scope; otherwise deleting a foreign-scope document would silently
    // evict the vector of the document that actually owns the id.
    if (result.deletedCount > 0) {
      await this.vectors.deleteOne({ _id: id } as any);
      logger.debug({ documentId: id }, 'Document deleted');
    }
    return result.deletedCount > 0;
  }

  async queryDocuments(query: PersistenceQuery): Promise<PersistenceResult> {
    const mongoQuery: Record<string, unknown> = { collection: query.collection };

    // Tenant-scoped queries never see another tenant's documents.
    if (query.tenantId) {
      mongoQuery.tenantId = query.tenantId;
    }

    // User-scoped queries (OD-25 D2) see only their own owner's documents.
    if (query.userId) {
      mongoQuery.userId = query.userId;
    }

    if (query.filter) {
      for (const [key, value] of Object.entries(query.filter)) {
        mongoQuery[`data.${key}`] = value;
      }
    }

    const total = await this.documents.countDocuments(mongoQuery);

    let cursor = this.documents.find(mongoQuery);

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

  async listBrainLogs(limit = MAX_BRAIN_LOG_ENTRIES): Promise<BrainLogRecord[]> {
    const entries = await this.brainLogs.find({})
      .sort({ timestamp: -1, _id: -1 })
      .limit(limit)
      .toArray();
    return entries.map(({ _id, ...entry }) => entry);
  }

  async appendBrainLog(entry: BrainLogRecord): Promise<void> {
    await this.brainLogs.insertOne(entry);
    const expired = await this.brainLogs.find({}, { projection: { _id: 1 } })
      .sort({ timestamp: -1, _id: -1 })
      .skip(MAX_BRAIN_LOG_ENTRIES)
      .toArray();
    if (expired.length > 0) {
      await this.brainLogs.deleteMany({ _id: { $in: expired.map(({ _id }) => _id) } });
    }
  }

  async saveBrainPerformanceMetric(metric: BrainPerformanceMetric): Promise<void> {
    const id = JSON.stringify([metric.provider, metric.model]);
    await this.brainPerformanceMetrics.replaceOne(
      { _id: id },
      { ...metric, _id: id },
      { upsert: true },
    );
  }

  async listBrainPerformanceMetrics(): Promise<BrainPerformanceMetric[]> {
    const metrics = await this.brainPerformanceMetrics.find({}).toArray();
    return metrics.map(({ _id, ...metric }) => metric);
  }

  async clearBrainPerformanceMetrics(): Promise<void> {
    await this.brainPerformanceMetrics.deleteMany({});
  }

  async searchVectors(query: VectorSearchQuery): Promise<VectorSearchResult[]> {
    // Bounded at the boundary: the cosine loop runs over the query vector's
    // length, so it must be capped before any iteration. Bad input is a miss,
    // not a crash.
    const queryVector = checkedFiniteVector(query.query);
    const filter: Record<string, unknown> = {};
    if (query.tenantId) filter.tenantId = query.tenantId;
    if (query.userId) filter.userId = query.userId;
    // An owner/tenant-scoped call never reads a vector tagged with a different
    // scope, and the document it resolves must still match the same scope — the
    // vector row and its source document are written together by one writer.
    const vectors = await this.vectors.find(filter).toArray();

    const results: VectorSearchResult[] = [];

    for (const entry of vectors) {
      // Never mix models: cosine across models (or dimensions) silently
      // produces meaningless scores. Vectors stored under a different model —
      // or without one, from before model tagging existed — are misses.
      if (query.model && entry.model !== query.model) continue;
      // Cheap pre-filter on the vector's own metadata before loading documents.
      if (entry.collection && entry.collection !== query.collection) continue;
      const score = this.cosineSimilarity(queryVector, entry.vector);
      if (score >= (query.minScore || 0)) {
        // The document is checked against the SAME scope the vector matched, so
        // legacy vectors carrying no tenant metadata still resolve to ownerless
        // documents rather than a neighbouring tenant's document.
        const doc = await this.getDocument(entry._id, query.userId, query.tenantId);
        if (doc && (!query.filter || this.matchesFilter(doc, query.filter))) {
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

  async saveMissionState(state: MissionState): Promise<void> {
    const doc = { ...state, _id: state.missionId } as any;
    await this.missions.replaceOne({ _id: state.missionId } as any, doc, { upsert: true });
    logger.debug({ missionId: state.missionId, status: state.status }, 'Mission state saved');
  }
  /**
   * A mission record, optionally narrowed to the tenant and owner that may read
   * it. An undefined scope keeps the service-to-service (unscoped) read.
   *
   * The owner narrows but does not exclude: mission-state writes run from the
   * mission runner (a service caller without identity headers), so records can
   * exist without a createdBy — including records written before the write
   * path stamped it, or erased by a later full-replace write that omitted it.
   * An owner-scoped read therefore matches the caller's missions plus the
   * tenant's unattributed ones; the tenant remains the isolation boundary.
   */
  private ownerFilter(owner: string): Record<string, unknown> {
    // In Mongo, null inside $in matches documents where the field is null OR missing.
    return { createdBy: { $in: [owner, null] } };
  }

  async getMissionState(missionId: string, tenantId?: string, owner?: string): Promise<MissionState | undefined> {
    const query: Record<string, unknown> = { missionId };
    if (tenantId) query.tenantId = tenantId;
    if (owner) Object.assign(query, this.ownerFilter(owner));
    const result = await this.missions.findOne(query as any);
    return result ? stripMongoId<MissionState>(result) : undefined;
  }

  async listMissionStates(tenantId?: string, owner?: string): Promise<MissionState[]> {
    const query: Record<string, unknown> = { ...(tenantId ? { tenantId } : {}), ...(owner ? this.ownerFilter(owner) : {}) };
    const results = await this.missions.find(query).toArray();
    return results.map((r) => stripMongoId<MissionState>(r));
  }

  /** True when the mission exists, belongs to this tenant, and is the caller's (or unattributed — see ownerFilter). */
  async missionOwnedBy(missionId: string, tenantId?: string, owner?: string): Promise<boolean> {
    if (!tenantId && !owner) return true;
    const query: Record<string, unknown> = { missionId };
    if (tenantId) query.tenantId = tenantId;
    if (owner) Object.assign(query, this.ownerFilter(owner));
    const result = await this.missions.findOne(query as any, { projection: { _id: 1 } });
    return Boolean(result);
  }

  async claimMissionRecoveryLease(
    missionId: string,
    ownerId: string,
    expiresAt: Date,
    now: Date,
  ): Promise<boolean> {
    try {
      const result = await this.missionRecoveryLeases.updateOne(
        {
          missionId,
          $or: [{ expiresAt: { $lte: now } }, { ownerId }],
        } as any,
        { $set: { ownerId, expiresAt } },
        { upsert: true },
      );
      return result.modifiedCount > 0 || result.upsertedCount > 0;
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11000) {
        return false;
      }
      throw error;
    }
  }

  async renewMissionRecoveryLease(missionId: string, ownerId: string, expiresAt: Date): Promise<boolean> {
    const result = await this.missionRecoveryLeases.updateOne(
      { missionId, ownerId } as any,
      { $set: { expiresAt } },
    );
    return result.modifiedCount > 0;
  }

  async releaseMissionRecoveryLease(missionId: string, ownerId: string): Promise<boolean> {
    const result = await this.missionRecoveryLeases.deleteOne({ missionId, ownerId } as any);
    return result.deletedCount > 0;
  }

  async deleteMissionState(missionId: string): Promise<void> {
    await this.missions.deleteOne({ missionId } as any);
    await this.missionRecoveryLeases.deleteOne({ missionId } as any);
    await this.missionPlans.deleteMany({ missionId } as any);
    await this.missionPhases.deleteMany({ missionId } as any);
    await this.missionTasks.deleteMany({ missionId } as any);
    await this.missionEvents.deleteMany({ missionId } as any);
  }

  async listPendingApprovals(tenantId?: string, owner?: string): Promise<Array<{ missionId: string; phaseId: string; phaseName: string; question: string; assistantId?: string; tasks?: Array<{ id: string; title: string; status: string; artifacts?: any[] }> }>> {
    const docs = await this.missionPlans.find({}).toArray();
    const result: Array<{ missionId: string; phaseId: string; phaseName: string; question: string; assistantId?: string; tasks?: Array<{ id: string; title: string; status: string; artifacts?: any[] }> }> = [];
    for (const doc of docs) {
      const phases = (doc.plan && Array.isArray(doc.plan.phases)) ? doc.plan.phases : [];
      const missionQuery: Record<string, unknown> = { missionId: doc.missionId };
      if (tenantId) missionQuery.tenantId = tenantId;
      if (owner) missionQuery.createdBy = owner;
      const mission = await this.missions.findOne(missionQuery as any);
      // A mission outside the caller's scope contributes nothing — including an
      // ownerless mission, which a scoped caller must never be told about.
      if (!mission) continue;
      const assistantId = mission?.assistantId;
      for (const phase of phases) {
        if (phase?.status === 'awaiting_approval') {
          result.push({
            missionId: doc.missionId,
            phaseId: phase.id,
            phaseName: phase.name || phase.id,
            question: phase.approvalQuestion || '',
            assistantId,
            tasks: phase.tasks?.map((t: any) => ({
              id: t.id,
              title: t.title,
              status: t.status,
              artifacts: t.artifacts,
            })) || [],
          });
        }
      }
    }
    return result;
  }

  async saveAgentState(state: AgentState): Promise<void> {
    const doc = { ...state, _id: state.agentId } as any;
    await this.agents.replaceOne({ _id: state.agentId } as any, doc, { upsert: true });
    logger.debug({ agentId: state.agentId }, 'Agent state saved');
  }

  async getAgentState(agentId: string): Promise<AgentState | undefined> {
    const result = await this.agents.findOne({ agentId } as any);
    return result ? stripMongoId<AgentState>(result) : undefined;
  }

  async listAgentStates(tenantId?: string): Promise<AgentState[]> {
    const query: Record<string, string> = tenantId ? { tenantId } : {};
    const results = await this.agents.find(query).toArray();
    return results.map((r) => stripMongoId<AgentState>(r));
  }

  async saveExecutionCheckpoint(checkpoint: AgentExecutionCheckpoint): Promise<void> {
    const id = `${checkpoint.agentId}:${checkpoint.taskId}`;
    const doc = { ...checkpoint, _id: id } as any;
    await this.executionCheckpoints.replaceOne({ _id: id } as any, doc, { upsert: true });
    logger.debug({ agentId: checkpoint.agentId, taskId: checkpoint.taskId }, 'Execution checkpoint saved');
  }

  async getExecutionCheckpoint(agentId: string, taskId: string): Promise<AgentExecutionCheckpoint | undefined> {
    const id = `${agentId}:${taskId}`;
    const result = await this.executionCheckpoints.findOne({ _id: id } as any);
    return result ? stripMongoId<AgentExecutionCheckpoint>(result) : undefined;
  }

  async deleteExecutionCheckpoint(agentId: string, taskId: string): Promise<void> {
    const id = `${agentId}:${taskId}`;
    await this.executionCheckpoints.deleteOne({ _id: id } as any );
    logger.debug({ agentId, taskId }, 'Execution checkpoint deleted');
  }

  async saveAssistant(definition: AssistantDefinition): Promise<AssistantDefinition> {
    const now = new Date();
    const existing = await this.assistants.findOne({ id: definition.id } as any);
    // Persist assistant without any `model` property
    const { model, ...rest } = definition as any;
    const assistant: AssistantDefinition = {
      ...(rest as any),
      createdAt: (existing as any)?.createdAt || definition.createdAt || now,
      updatedAt: now,
    } as any;
    await this.assistants.replaceOne({ id: assistant.id } as any, assistant as any, { upsert: true });
    logger.debug({ assistantId: definition.id }, 'Assistant saved');
    return assistant;
  }

  async getAssistant(id: string): Promise<AssistantDefinition | undefined> {
    const result = await this.assistants.findOne({ id } as any);
    return result ?? undefined;
  }

  async listAssistants(tenantId?: string): Promise<AssistantDefinition[]> {
    const query: Record<string, string> = tenantId ? { tenantId } : {};
    const results = await this.assistants.find(query as any).toArray();
    return results.map((r) => stripMongoId<AssistantDefinition>(r));
  }

  async deleteAssistant(id: string): Promise<boolean> {
    const result = await this.assistants.deleteOne({ id } as any);
    await this.assistantRuntimes.deleteOne({ _id: id } as any);
    const existed = result.deletedCount > 0;
    if (existed) logger.debug({ assistantId: id }, 'Assistant deleted');
    return existed;
  }

  async saveAssistantRuntime(assistantId: string, config: AssistantRuntimeConfig): Promise<void> {
    const doc = { ...config, _id: assistantId } as any;
    await this.assistantRuntimes.replaceOne({ _id: assistantId } as any, doc, { upsert: true });
    logger.debug({ assistantId }, 'Assistant runtime saved');
  }

  async getAssistantRuntime(assistantId: string): Promise<AssistantRuntimeConfig | undefined> {
    const result = await this.assistantRuntimes.findOne({ _id: assistantId } as any);
    return result ? stripMongoId<AssistantRuntimeConfig>(result) : undefined;
  }

  async listAssistantRuntimes(): Promise<AssistantRuntimeConfig[]> {
    const results = await this.assistantRuntimes.find({}).toArray();
    return results.map((r) => stripMongoId<AssistantRuntimeConfig>(r));
  }

  async saveTemplate(template: AssistantTemplate): Promise<AssistantTemplate> {
    const now = new Date();
    const existing = await this.assistantTemplates.findOne({ id: template.id } as any);
    const saved: AssistantTemplate = {
      ...template,
      createdAt: (existing as any)?.createdAt || template.createdAt || now,
      updatedAt: now,
    };
    await this.assistantTemplates.replaceOne({ id: saved.id } as any, saved as any, { upsert: true });
    logger.debug({ templateId: template.id }, 'Assistant template saved');
    return saved;
  }

  async getTemplate(id: string): Promise<AssistantTemplate | undefined> {
    const result = await this.assistantTemplates.findOne({ id } as any);
    return result ?? undefined;
  }

  async listTemplates(): Promise<AssistantTemplate[]> {
    const results = await this.assistantTemplates.find({}).toArray();
    return results.map((r) => stripMongoId<AssistantTemplate>(r));
  }

  async deleteTemplate(id: string): Promise<boolean> {
    const result = await this.assistantTemplates.deleteOne({ id } as any);
    const existed = result.deletedCount > 0;
    if (existed) logger.debug({ templateId: id }, 'Assistant template deleted');
    return existed;
  }

  async saveMissionPlan(missionId: string, plan: any): Promise<any> {
    const [existing, storedTasks] = await Promise.all([
      this.missionPlans.findOne({ missionId }),
      this.missionTasks.find({ missionId }).toArray(),
    ]);
    const mergedPlan = preserveCompletedMissionTaskResults(existing?.plan, plan, storedTasks);
    await this.missionPlans.replaceOne({ missionId }, { missionId, plan: mergedPlan }, { upsert: true });
    return mergedPlan;
  }

  async getMissionPlan(missionId: string): Promise<any | undefined> {
    const result = await this.missionPlans.findOne({ missionId });
    return result?.plan;
  }

  async updateMissionPhase(missionId: string, phaseId: string, update: any): Promise<any> {
    const existing = await this.missionPhases.findOne({ missionId, id: phaseId });
    const merged = { ...(existing || { id: phaseId, missionId, phaseId }), ...update, id: phaseId, missionId, updatedAt: Date.now(), phaseId };
    await this.missionPhases.replaceOne({ missionId, id: phaseId }, merged, { upsert: true });

    const planResult = await this.missionPlans.findOne({ missionId });
    if (planResult?.plan && Array.isArray(planResult.plan.phases)) {
      const newPhases = planResult.plan.phases.map((p: any) =>
        p.id === phaseId ? { ...p, ...update } : p
      );
      await this.missionPlans.replaceOne({ missionId }, { missionId, plan: { ...planResult.plan, phases: newPhases } }, { upsert: true });
    }

    return merged;
  }

  async getMissionPhase(missionId: string, phaseId: string): Promise<any | undefined> {
    const result = await this.missionPhases.findOne({ missionId, id: phaseId });
    return result;
  }

  async updateMissionTask(missionId: string, taskId: string, update: any): Promise<any> {
    const existing = await this.missionTasks.findOne({ missionId, taskId });
    const merged = { ...(existing || { id: taskId, taskId, missionId }), ...update, id: taskId, taskId, missionId, updatedAt: Date.now() };
    await this.missionTasks.replaceOne({ missionId, taskId }, merged, { upsert: true });

    const planResult = await this.missionPlans.findOne({ missionId });
    if (planResult?.plan && Array.isArray(planResult.plan.phases)) {
      const newPhases = planResult.plan.phases.map((phase: any) => {
        if (Array.isArray(phase.tasks)) {
          const newTasks = phase.tasks.map((t: any) =>
            t.id === taskId ? { ...t, ...update } : t
          );
          return { ...phase, tasks: newTasks };
        }
        return phase;
      });
      await this.missionPlans.replaceOne({ missionId }, { missionId, plan: { ...planResult.plan, phases: newPhases } }, { upsert: true });
    }

    return merged;
  }

  async getMissionTask(missionId: string, taskId: string): Promise<any | undefined> {
    const result = await this.missionTasks.findOne({ missionId, taskId });
    return result;
  }

  async appendMissionEvent(missionId: string, event: any): Promise<any> {
    const now = event.timestamp || Date.now();
    const fingerprint = missionEventFingerprint(missionId, event);
    const id = event.id || `event:${missionId}|${fingerprint}|${now}`;

    // Idempotency: coalesce an identical logical event that was already
    // persisted within the dedup window (retry, resume replay, or double
    // broadcast) into the original event, keeping its single id.
    try {
      const existing = await this.missionEvents.findOne(
        {
          missionId,
          fingerprint,
          timestamp: { $gte: new Date(now - EVENT_DEDUP_WINDOW_MS) },
        },
        { sort: { timestamp: -1 } },
      );
      if (existing) return existing;
    } catch (err) {
      logger.warn({ missionId, fingerprint, err }, 'Mission event dedup lookup failed; proceeding to insert');
    }

    const e = { ...event, id, fingerprint, timestamp: now, missionId };
    await this.missionEvents.insertOne(e);
    return e;
  }

  async listMissionEvents(missionId: string, options?: { type?: string; omitAmendmentPlan?: boolean }): Promise<any[]> {
    const filter = { missionId, ...(options?.type ? { type: options.type } : {}) };
    if (options?.omitAmendmentPlan) {
      // The current plan is retrieved separately; historical snapshots can be gigabytes.
      return this.missionEvents.aggregate([
        { $match: filter },
        { $sort: { timestamp: 1 } },
        { $set: { 'data.plan': { $cond: [{ $eq: ['$type', 'phase_plan_amended'] }, '$$REMOVE', '$data.plan'] } } },
      ]).toArray();
    }
    return this.missionEvents.find(filter).sort({ timestamp: 1 }).toArray();
  }

  async upsertVector(id: string, vector: number[], meta: VectorUpsertMeta = {}): Promise<void> {
    const safeId = checkedVectorId(id);
    const safeVector = checkedFiniteVector(vector);
    const safeMeta = checkedVectorMeta(meta);
    const doc = { _id: safeId, vector: safeVector, ...safeMeta };
    await this.vectors.replaceOne({ _id: safeId }, doc, { upsert: true });
  }

  /** The stored vector and its metadata, or undefined when none exists. */
  async getVector(id: string): Promise<(VectorUpsertMeta & { vector: number[] }) | undefined> {
    const safeId = checkedVectorId(id);
    const entry = await this.vectors.findOne({ _id: safeId });
    if (!entry) return undefined;
    const { _id, vector, ...meta } = entry;
    return { vector, ...meta };
  }

  /** Deletes a stored vector. Returns whether one existed. */
  async deleteVector(id: string): Promise<boolean> {
    const safeId = checkedVectorId(id);
    const result = await this.vectors.deleteOne({ _id: safeId });
    return result.deletedCount > 0;
  }

  private cosineSimilarity(a: number[], b: number[]): number {
    if (a.length !== b.length) return 0;
    // Constant-bounded: iteration count never depends on an array length.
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

  private matchesFilter(doc: PersistenceDocument, filter: Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, value]) => {
      const docValue = (doc.data as any)?.[key];
      return JSON.stringify(docValue) === JSON.stringify(value);
    });
  }
}

/**
 * Stable, order-independent stringification of a fingerprintable value.
 */
function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${key}:${stableStringify((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return String(value);
}

/**
 * Fingerprint of a logical mission event: mission-scoped, keyed on event type,
 * phase/task context, and the human-visible content (message, question,
 * response, error, reason, output). Identical fingerprints within
 * EVENT_DEDUP_WINDOW_MS are coalesced so resume/retry replays and double
 * broadcasts persist once. Legitimate repeats (e.g. a task retried with a
 * different outcome, or planner progress whose content changed) hash
 * differently and are still appended.
 */
function missionEventFingerprint(missionId: string, event: any): string {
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

