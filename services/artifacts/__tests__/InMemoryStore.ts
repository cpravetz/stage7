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
} from '../src/types';
import { AssistantDefinition, AssistantTemplate, AssistantRuntimeConfig } from '@stage7/shared';
import { logger } from '@stage7/shared';
import { createHash } from 'node:crypto';
import { preserveCompletedMissionTaskResults } from '../src/services/missionPlanPersistence';

// Mirrors MongoStore.EVENT_DEDUP_WINDOW_MS: identical logical events re-emitted
// within this window (retry, resume replay, double broadcast) coalesce into one.
const EVENT_DEDUP_WINDOW_MS = 10 * 60 * 1000;

export class InMemoryStore {
  private documents: Map<string, PersistenceDocument> = new Map();
  private brainLogs: BrainLogRecord[] = [];
  private brainPerformanceMetrics = new Map<string, BrainPerformanceMetric>();
  private missions: Map<string, MissionState> = new Map();
  private missionRecoveryLeases: Map<string, MissionRecoveryLease> = new Map();
  private agents: Map<string, AgentState> = new Map();
  private executionCheckpoints: Map<string, AgentExecutionCheckpoint> = new Map();
  private vectors: Map<string, { vector: number[] } & VectorUpsertMeta> = new Map();
  private assistants: Map<string, AssistantDefinition> = new Map();
  private assistantRuntimes: Map<string, AssistantRuntimeConfig> = new Map();
  private assistantTemplates: Map<string, AssistantTemplate> = new Map();
  private missionPlans: Map<string, any> = new Map();
  private missionPhases: Map<string, Map<string, any>> = new Map();
  private missionTasks: Map<string, Map<string, any>> = new Map();
  private missionEvents: Map<string, any[]> = new Map();

  createDocument(doc: Omit<PersistenceDocument, 'createdAt' | 'updatedAt'>): Promise<PersistenceDocument> {
    const now = new Date();
    const document: PersistenceDocument = {
      ...doc,
      createdAt: now,
      updatedAt: now,
    };
    this.documents.set(document.id, document);
    logger.debug({ documentId: document.id, collection: document.collection }, 'Document created');
    return Promise.resolve(document);
  }

  getDocument(id: string, owner?: string): Promise<PersistenceDocument | undefined> {
    // Mirrors MongoStore: a user-scoped read only ever sees its own owner's
    // document; ownerless callers keep the legacy plain-id lookup.
    if (owner) {
      const owned = Array.from(this.documents.values()).find((d) => d.id === id && d.userId === owner);
      return Promise.resolve(owned);
    }
    return Promise.resolve(this.documents.get(id));
  }

  updateDocument(id: string, updates: Partial<PersistenceDocument>, owner?: string): Promise<PersistenceDocument | undefined> {
    const existing = owner
      ? Array.from(this.documents.values()).find((d) => d.id === id && d.userId === owner)
      : this.documents.get(id);
    if (!existing) return Promise.resolve(undefined);

    const updated: PersistenceDocument = {
      ...existing,
      ...updates,
      id: existing.id,
      // Ownership is set at creation and never moved by an update.
      userId: existing.userId,
      updatedAt: new Date(),
    };
    this.documents.set(existing.id, updated);
    logger.debug({ documentId: id }, 'Document updated');
    return Promise.resolve(updated);
  }

  deleteDocument(id: string, owner?: string): Promise<boolean> {
    const existing = owner
      ? Array.from(this.documents.values()).find((d) => d.id === id && d.userId === owner)
      : this.documents.get(id);
    const existed = Boolean(existing);
    if (existing) this.documents.delete(existing.id);
    this.vectors.delete(id);
    if (existed) logger.debug({ documentId: id }, 'Document deleted');
    return Promise.resolve(existed);
  }

  queryDocuments(query: PersistenceQuery): Promise<PersistenceResult> {
    let results = Array.from(this.documents.values()).filter(d => d.collection === query.collection);

    // User-scoped queries (OD-25 D2) see only their own owner's documents.
    if (query.userId) {
      results = results.filter(d => d.userId === query.userId);
    }

    if (query.filter) {
      results = results.filter(doc => {
        return Object.entries(query.filter!).every(([key, value]) => {
          const docValue = (doc.data as any)?.[key];
          if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            return JSON.stringify(docValue) === JSON.stringify(value);
          }
          return docValue === value;
        });
      });
    }

    const total = results.length;
    const offset = query.offset || 0;
    const limit = query.limit || 10;

    if (query.sort) {
      const [field, direction] = Object.entries(query.sort)[0];
      results.sort((a, b) => {
        const aVal = (a.data as any)?.[field];
        const bVal = (b.data as any)?.[field];
        if (aVal === bVal) return a.id > b.id ? 1 : -1;
        if (direction === -1) return aVal > bVal ? -1 : 1;
        return aVal > bVal ? 1 : -1;
      });
    }

    const paginated = results.slice(offset, offset + limit);

    return Promise.resolve({
      documents: paginated,
      total,
      hasMore: offset + limit < total,
    });
  }

  listBrainLogs(limit = 200): Promise<BrainLogRecord[]> {
    return Promise.resolve(this.brainLogs.slice(0, limit));
  }

  appendBrainLog(entry: BrainLogRecord): Promise<void> {
    this.brainLogs.unshift(entry);
    this.brainLogs.length = Math.min(this.brainLogs.length, 200);
    return Promise.resolve();
  }

  saveBrainPerformanceMetric(metric: BrainPerformanceMetric): Promise<void> {
    this.brainPerformanceMetrics.set(JSON.stringify([metric.provider, metric.model]), metric);
    return Promise.resolve();
  }

  listBrainPerformanceMetrics(): Promise<BrainPerformanceMetric[]> {
    return Promise.resolve(Array.from(this.brainPerformanceMetrics.values()));
  }

  clearBrainPerformanceMetrics(): Promise<void> {
    this.brainPerformanceMetrics.clear();
    return Promise.resolve();
  }

  searchVectors(query: VectorSearchQuery): Promise<VectorSearchResult[]> {
    const results: VectorSearchResult[] = [];

    for (const [id, entry] of this.vectors.entries()) {
      if (query.model && entry.model !== query.model) continue;
      if (entry.collection && entry.collection !== query.collection) continue;
      const score = this.cosineSimilarity(query.query, entry.vector);
      if (score >= (query.minScore || 0)) {
        const doc = this.documents.get(id);
        if (doc && (!query.filter || this.matchesFilter(doc, query.filter))) {
          results.push({
            id,
            score,
            document: doc,
          });
        }
      }
    }

    results.sort((a, b) => b.score - a.score);
    return Promise.resolve(results.slice(0, query.limit || 10));
  }

  saveMissionState(state: MissionState): Promise<void> {
    this.missions.set(state.missionId, state);
    logger.debug({ missionId: state.missionId, status: state.status }, 'Mission state saved');
    return Promise.resolve();
  }

  getMissionState(missionId: string): Promise<MissionState | undefined> {
    return Promise.resolve(this.missions.get(missionId));
  }

  listMissionStates(tenantId?: string): Promise<MissionState[]> {
    const all = Array.from(this.missions.values());
    if (!tenantId) return Promise.resolve(all);
    return Promise.resolve(all.filter((m) => m.tenantId === tenantId));
  }

  claimMissionRecoveryLease(
    missionId: string,
    ownerId: string,
    expiresAt: Date,
    now: Date,
  ): Promise<boolean> {
    const existing = this.missionRecoveryLeases.get(missionId);
    if (existing && existing.ownerId !== ownerId && existing.expiresAt > now) {
      return Promise.resolve(false);
    }
    this.missionRecoveryLeases.set(missionId, { missionId, ownerId, expiresAt });
    return Promise.resolve(true);
  }

  renewMissionRecoveryLease(missionId: string, ownerId: string, expiresAt: Date): Promise<boolean> {
    const existing = this.missionRecoveryLeases.get(missionId);
    if (!existing || existing.ownerId !== ownerId) return Promise.resolve(false);
    this.missionRecoveryLeases.set(missionId, { ...existing, expiresAt });
    return Promise.resolve(true);
  }

  releaseMissionRecoveryLease(missionId: string, ownerId: string): Promise<boolean> {
    const existing = this.missionRecoveryLeases.get(missionId);
    if (!existing || existing.ownerId !== ownerId) return Promise.resolve(false);
    this.missionRecoveryLeases.delete(missionId);
    return Promise.resolve(true);
  }

  async deleteMissionState(missionId: string): Promise<void> {
    this.missions.delete(missionId);
    this.missionRecoveryLeases.delete(missionId);
    this.missionPlans.delete(missionId);
    this.missionPhases.delete(missionId);
    this.missionTasks.delete(missionId);
    this.missionEvents.delete(missionId);
    return Promise.resolve();
  }

  saveAgentState(state: AgentState): Promise<void> {
    this.agents.set(state.agentId, state);
    logger.debug({ agentId: state.agentId }, 'Agent state saved');
    return Promise.resolve();
  }

  getAgentState(agentId: string): Promise<AgentState | undefined> {
    return Promise.resolve(this.agents.get(agentId));
  }

  listAgentStates(tenantId?: string): Promise<AgentState[]> {
    const all = Array.from(this.agents.values());
    if (!tenantId) return Promise.resolve(all);
    return Promise.resolve(all.filter((a) => a.tenantId === tenantId));
  }

  saveExecutionCheckpoint(checkpoint: AgentExecutionCheckpoint): Promise<void> {
    const id = `${checkpoint.agentId}:${checkpoint.taskId}`;
    this.executionCheckpoints.set(id, checkpoint);
    logger.debug({ agentId: checkpoint.agentId, taskId: checkpoint.taskId }, 'Execution checkpoint saved');
    return Promise.resolve();
  }

  getExecutionCheckpoint(agentId: string, taskId: string): Promise<AgentExecutionCheckpoint | undefined> {
    const id = `${agentId}:${taskId}`;
    return Promise.resolve(this.executionCheckpoints.get(id));
  }

  deleteExecutionCheckpoint(agentId: string, taskId: string): Promise<void> {
    const id = `${agentId}:${taskId}`;
    this.executionCheckpoints.delete(id);
    logger.debug({ agentId, taskId }, 'Execution checkpoint deleted');
    return Promise.resolve();
  }

  saveAssistant(definition: AssistantDefinition): Promise<AssistantDefinition> {
    const now = new Date();
    const existing = this.assistants.get(definition.id);
    // Persist assistant without any `model` property
    const { model, ...rest } = definition as any;
    const assistant: AssistantDefinition = {
      ...(rest as any),
      createdAt: existing?.createdAt || definition.createdAt || now,
      updatedAt: now,
    } as any;
    this.assistants.set(definition.id, assistant);
    logger.debug({ assistantId: definition.id }, 'Assistant saved');
    return Promise.resolve(assistant);
  }

  getAssistant(id: string): Promise<AssistantDefinition | undefined> {
    return Promise.resolve(this.assistants.get(id));
  }

  listAssistants(tenantId?: string): Promise<AssistantDefinition[]> {
    const all = Array.from(this.assistants.values());
    if (tenantId) {
      return Promise.resolve(all.filter((a) => a.tenantId === tenantId));
    }
    return Promise.resolve(all);
  }

  deleteAssistant(id: string): Promise<boolean> {
    const existed = this.assistants.has(id);
    this.assistants.delete(id);
    this.assistantRuntimes.delete(id);
    if (existed) logger.debug({ assistantId: id }, 'Assistant deleted');
    return Promise.resolve(existed);
  }

  saveAssistantRuntime(assistantId: string, config: AssistantRuntimeConfig): Promise<void> {
    this.assistantRuntimes.set(assistantId, config);
    logger.debug({ assistantId }, 'Assistant runtime saved');
    return Promise.resolve();
  }

  getAssistantRuntime(assistantId: string): Promise<AssistantRuntimeConfig | undefined> {
    return Promise.resolve(this.assistantRuntimes.get(assistantId));
  }

  listAssistantRuntimes(): Promise<AssistantRuntimeConfig[]> {
    return Promise.resolve(Array.from(this.assistantRuntimes.values()));
  }

  saveTemplate(template: AssistantTemplate): Promise<AssistantTemplate> {
    const now = new Date();
    const existing = this.assistantTemplates.get(template.id);
    const saved: AssistantTemplate = {
      ...template,
      createdAt: existing?.createdAt || template.createdAt || now,
      updatedAt: now,
    };
    this.assistantTemplates.set(template.id, saved);
    logger.debug({ templateId: template.id }, 'Assistant template saved');
    return Promise.resolve(saved);
  }

  getTemplate(id: string): Promise<AssistantTemplate | undefined> {
    return Promise.resolve(this.assistantTemplates.get(id));
  }

  listTemplates(): Promise<AssistantTemplate[]> {
    return Promise.resolve(Array.from(this.assistantTemplates.values()));
  }

  deleteTemplate(id: string): Promise<boolean> {
    const existed = this.assistantTemplates.has(id);
    this.assistantTemplates.delete(id);
    if (existed) logger.debug({ templateId: id }, 'Assistant template deleted');
    return Promise.resolve(existed);
  }

  upsertVector(id: string, vector: number[], meta: VectorUpsertMeta = {}): Promise<void> {
    this.vectors.set(id, { vector, ...meta });
    return Promise.resolve();
  }

  getVector(id: string): Promise<(VectorUpsertMeta & { vector: number[] }) | undefined> {
    const entry = this.vectors.get(id);
    if (!entry) return Promise.resolve(undefined);
    const { vector, ...meta } = entry;
    return Promise.resolve({ vector, ...meta });
  }

  deleteVector(id: string): Promise<boolean> {
    return Promise.resolve(this.vectors.delete(id));
  }


  saveMissionPlan(missionId: string, plan: any): Promise<any> {
    const mergedPlan = preserveCompletedMissionTaskResults(
      this.missionPlans.get(missionId),
      plan,
      [...(this.missionTasks.get(missionId)?.values() || [])],
    );
    this.missionPlans.set(missionId, mergedPlan);
    return Promise.resolve(mergedPlan);
  }
  getMissionPlan(missionId: string): Promise<any | undefined> {
    return Promise.resolve(this.missionPlans.get(missionId));
  }
  updateMissionPhase(missionId: string, phaseId: string, update: any): Promise<any> {
    let phases = this.missionPhases.get(missionId);
    if (!phases) { phases = new Map(); this.missionPhases.set(missionId, phases); }
    const existing = phases.get(phaseId) || { id: phaseId, missionId };
    const merged = { ...existing, ...update, id: phaseId, missionId, updatedAt: Date.now() };
    phases.set(phaseId, merged);

    const plan = this.missionPlans.get(missionId);
    if (plan && Array.isArray(plan.phases)) {
      const newPhases = plan.phases.map((p: any) =>
        p.id === phaseId ? { ...p, ...update } : p
      );
      this.missionPlans.set(missionId, { ...plan, phases: newPhases });
    }

    return Promise.resolve(merged);
  }
  getMissionPhase(missionId: string, phaseId: string): Promise<any | undefined> {
    return Promise.resolve(this.missionPhases.get(missionId)?.get(phaseId));
  }

  async listPendingApprovals(): Promise<Array<{ missionId: string; phaseId: string; phaseName: string; question: string; assistantId?: string; tasks?: Array<{ id: string; title: string; status: string; artifacts?: any[] }> }>> {
    const result: Array<{ missionId: string; phaseId: string; phaseName: string; question: string; assistantId?: string; tasks?: Array<{ id: string; title: string; status: string; artifacts?: any[] }> }> = [];
    for (const [missionId, phases] of this.missionPhases) {
      const missionState = this.missions.get(missionId);
      const assistantId = missionState?.assistantId;
      for (const [phaseId, phase] of phases) {
        if (phase?.status === 'awaiting_approval') {
          const planPhase = this.missionPlans.get(missionId)?.phases
            ?.find((candidate: any) => candidate.id === phaseId);
          result.push({
            missionId,
            phaseId,
            phaseName: (phase.name as string) || phaseId,
            question: (phase.approvalQuestion as string) || '',
            assistantId,
            tasks: planPhase?.tasks?.map((t: any) => ({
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
  updateMissionTask(missionId: string, taskId: string, update: any): Promise<any> {
    let tasks = this.missionTasks.get(missionId);
    if (!tasks) { tasks = new Map(); this.missionTasks.set(missionId, tasks); }
    const existing = tasks.get(taskId) || { id: taskId, missionId };
    const merged = { ...existing, ...update, id: taskId, taskId, missionId, updatedAt: Date.now() };
    tasks.set(taskId, merged);

    const plan = this.missionPlans.get(missionId);
    if (plan && Array.isArray(plan.phases)) {
      const newPhases = plan.phases.map((phase: any) => {
        if (Array.isArray(phase.tasks)) {
          const newTasks = phase.tasks.map((t: any) =>
            t.id === taskId ? { ...t, ...update } : t
          );
          return { ...phase, tasks: newTasks };
        }
        return phase;
      });
      this.missionPlans.set(missionId, { ...plan, phases: newPhases });
    }

    return Promise.resolve(merged);
  }
  getMissionTask(missionId: string, taskId: string): Promise<any | undefined> {
    return Promise.resolve(this.missionTasks.get(missionId)?.get(taskId));
  }
  appendMissionEvent(missionId: string, event: any): Promise<any> {
    const now = event.timestamp || Date.now();
    const fingerprint = missionEventFingerprint(missionId, event);
    const id = event.id || `event:${missionId}|${fingerprint}|${now}`;
    const existing = (this.missionEvents.get(missionId) || []).find((stored) => {
      if (stored.fingerprint !== fingerprint) return false;
      const storedAt = typeof stored.timestamp === 'number' ? stored.timestamp : new Date(stored.timestamp).getTime();
      return now - storedAt <= EVENT_DEDUP_WINDOW_MS;
    });
    if (existing) return Promise.resolve(existing);
    const e = { ...event, id, fingerprint, timestamp: now, missionId };
    const list = this.missionEvents.get(missionId) || [];
    list.push(e);
    this.missionEvents.set(missionId, list);
    return Promise.resolve(e);
  }
  listMissionEvents(missionId: string, options?: { type?: string; omitAmendmentPlan?: boolean }): Promise<any[]> {
    const events = (this.missionEvents.get(missionId) || [])
      .filter((event) => !options?.type || event.type === options.type)
      .map((event) => {
        if (!options?.omitAmendmentPlan || event.type !== 'phase_plan_amended' || !event.data) return event;
        const { plan: _plan, ...data } = event.data;
        return { ...event, data };
      });
    return Promise.resolve(events);
  }
  private cosineSimilarity(a: number[], b: number[]): number {
    if (a.length !== b.length) return 0;
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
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
