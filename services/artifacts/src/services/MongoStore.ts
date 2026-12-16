import { MongoStoreConnection, MongoCollections, createCollections } from './mongo-store/connection';
import {
  createDocument,
  getDocument,
  updateDocument,
  deleteDocument,
  queryDocuments,
} from './mongo-store/documents';
import {
  listBrainLogs,
  appendBrainLog,
  saveBrainPerformanceMetric,
  listBrainPerformanceMetrics,
  clearBrainPerformanceMetrics,
} from './mongo-store/brain';
import {
  searchVectors,
  upsertVector,
  getVector,
  deleteVector,
} from './mongo-store/vectors';
import {
  saveMissionState,
  getMissionState,
  listMissionStates,
  missionOwnedBy,
  claimMissionRecoveryLease,
  renewMissionRecoveryLease,
  releaseMissionRecoveryLease,
  deleteMissionState,
  listPendingApprovals,
  saveMissionPlan,
  getMissionPlan,
  updateMissionPhase,
  getMissionPhase,
  updateMissionTask,
  getMissionTask,
  appendMissionEvent,
  listMissionEvents,
} from './mongo-store/missions';
import {
  saveAgentState,
  getAgentState,
  listAgentStates,
  saveExecutionCheckpoint,
  getExecutionCheckpoint,
  deleteExecutionCheckpoint,
} from './mongo-store/agents';
import {
  saveAssistant,
  getAssistant,
  listAssistants,
  deleteAssistant,
  saveAssistantRuntime,
  getAssistantRuntime,
  listAssistantRuntimes,
  saveTemplate,
  getTemplate,
  listTemplates,
  deleteTemplate,
} from './mongo-store/assistants';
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
  AgentState,
  AgentExecutionCheckpoint,
} from '../types';
import { AssistantDefinition, AssistantTemplate, AssistantRuntimeConfig } from '@stage7/shared';
import { MAX_VECTOR_DIM } from './mongo-store/serialization';

export class MongoStore extends MongoStoreConnection {
  private _collectionsCache: MongoCollections | null = null;

  get collections(): MongoCollections {
    if (!this._collectionsCache) {
      throw new Error('Collections not initialized. Call connect() first.');
    }
    return this._collectionsCache;
  }

  protected override async initialize(): Promise<void> {
    await super.initialize();
    this._collectionsCache = createCollections(this.db!);
  }

  async createDocument(doc: Omit<PersistenceDocument, 'createdAt' | 'updatedAt'>): Promise<PersistenceDocument> {
    return createDocument(this.collections, doc);
  }

  async getDocument(id: string, owner?: string, tenantId?: string): Promise<PersistenceDocument | undefined> {
    return getDocument(this.collections, id, owner, tenantId);
  }

  async updateDocument(id: string, updates: Partial<PersistenceDocument>, owner?: string, tenantId?: string): Promise<PersistenceDocument | undefined> {
    return updateDocument(this.collections, id, updates, owner, tenantId);
  }

  async deleteDocument(id: string, owner?: string, tenantId?: string): Promise<boolean> {
    return deleteDocument(this.collections, id, owner, tenantId);
  }

  async queryDocuments(query: PersistenceQuery): Promise<PersistenceResult> {
    return queryDocuments(this.collections, query);
  }

  async listBrainLogs(limit = 200): Promise<BrainLogRecord[]> {
    return listBrainLogs(this.collections, limit);
  }

  async appendBrainLog(entry: BrainLogRecord): Promise<void> {
    return appendBrainLog(this.collections, entry);
  }

  async saveBrainPerformanceMetric(metric: BrainPerformanceMetric): Promise<void> {
    return saveBrainPerformanceMetric(this.collections, metric);
  }

  async listBrainPerformanceMetrics(): Promise<BrainPerformanceMetric[]> {
    return listBrainPerformanceMetrics(this.collections);
  }

  async clearBrainPerformanceMetrics(): Promise<void> {
    return clearBrainPerformanceMetrics(this.collections);
  }

  async searchVectors(query: VectorSearchQuery): Promise<VectorSearchResult[]> {
    return searchVectors(this.collections, query);
  }

  async upsertVector(id: string, vector: number[], meta: VectorUpsertMeta = {}): Promise<void> {
    return upsertVector(this.collections, id, vector, meta);
  }

  async getVector(id: string): Promise<(VectorUpsertMeta & { vector: number[] }) | undefined> {
    return getVector(this.collections, id);
  }

  async deleteVector(id: string): Promise<boolean> {
    return deleteVector(this.collections, id);
  }

  async saveMissionState(state: MissionState): Promise<void> {
    return saveMissionState(this.collections, state);
  }

  async getMissionState(missionId: string, tenantId?: string, owner?: string): Promise<MissionState | undefined> {
    return getMissionState(this.collections, missionId, tenantId, owner);
  }

  async listMissionStates(tenantId?: string, owner?: string): Promise<MissionState[]> {
    return listMissionStates(this.collections, tenantId, owner);
  }

  async missionOwnedBy(missionId: string, tenantId?: string, owner?: string): Promise<boolean> {
    return missionOwnedBy(this.collections, missionId, tenantId, owner);
  }

  async claimMissionRecoveryLease(missionId: string, ownerId: string, expiresAt: Date, now: Date): Promise<boolean> {
    return claimMissionRecoveryLease(this.collections, missionId, ownerId, expiresAt, now);
  }

  async renewMissionRecoveryLease(missionId: string, ownerId: string, expiresAt: Date): Promise<boolean> {
    return renewMissionRecoveryLease(this.collections, missionId, ownerId, expiresAt);
  }

  async releaseMissionRecoveryLease(missionId: string, ownerId: string): Promise<boolean> {
    return releaseMissionRecoveryLease(this.collections, missionId, ownerId);
  }

  async deleteMissionState(missionId: string): Promise<void> {
    return deleteMissionState(this.collections, missionId);
  }

  async listPendingApprovals(tenantId?: string, owner?: string): Promise<Array<{ missionId: string; phaseId: string; phaseName: string; question: string; assistantId?: string; tasks?: Array<{ id: string; title: string; status: string; artifacts?: any[] }> }>> {
    return listPendingApprovals(this.collections, tenantId, owner);
  }

  async saveAgentState(state: AgentState): Promise<void> {
    return saveAgentState(this.collections, state);
  }

  async getAgentState(agentId: string): Promise<AgentState | undefined> {
    return getAgentState(this.collections, agentId);
  }

  async listAgentStates(tenantId?: string): Promise<AgentState[]> {
    return listAgentStates(this.collections, tenantId);
  }

  async saveExecutionCheckpoint(checkpoint: AgentExecutionCheckpoint): Promise<void> {
    return saveExecutionCheckpoint(this.collections, checkpoint);
  }

  async getExecutionCheckpoint(agentId: string, taskId: string): Promise<AgentExecutionCheckpoint | undefined> {
    return getExecutionCheckpoint(this.collections, agentId, taskId);
  }

  async deleteExecutionCheckpoint(agentId: string, taskId: string): Promise<void> {
    return deleteExecutionCheckpoint(this.collections, agentId, taskId);
  }

  async saveAssistant(definition: AssistantDefinition): Promise<AssistantDefinition> {
    return saveAssistant(this.collections, definition);
  }

  async getAssistant(id: string): Promise<AssistantDefinition | undefined> {
    return getAssistant(this.collections, id);
  }

  async listAssistants(tenantId?: string): Promise<AssistantDefinition[]> {
    return listAssistants(this.collections, tenantId);
  }

  async deleteAssistant(id: string): Promise<boolean> {
    return deleteAssistant(this.collections, id);
  }

  async saveAssistantRuntime(assistantId: string, config: AssistantRuntimeConfig): Promise<void> {
    return saveAssistantRuntime(this.collections, assistantId, config);
  }

  async getAssistantRuntime(assistantId: string): Promise<AssistantRuntimeConfig | undefined> {
    return getAssistantRuntime(this.collections, assistantId);
  }

  async listAssistantRuntimes(): Promise<AssistantRuntimeConfig[]> {
    return listAssistantRuntimes(this.collections);
  }

  async saveTemplate(template: AssistantTemplate): Promise<AssistantTemplate> {
    return saveTemplate(this.collections, template);
  }

  async getTemplate(id: string): Promise<AssistantTemplate | undefined> {
    return getTemplate(this.collections, id);
  }

  async listTemplates(): Promise<AssistantTemplate[]> {
    return listTemplates(this.collections);
  }

  async deleteTemplate(id: string): Promise<boolean> {
    return deleteTemplate(this.collections, id);
  }

  async saveMissionPlan(missionId: string, plan: any): Promise<any> {
    return saveMissionPlan(this.collections, missionId, plan);
  }

  async getMissionPlan(missionId: string): Promise<any | undefined> {
    return getMissionPlan(this.collections, missionId);
  }

  async updateMissionPhase(missionId: string, phaseId: string, update: any): Promise<any> {
    return updateMissionPhase(this.collections, missionId, phaseId, update);
  }

  async getMissionPhase(missionId: string, phaseId: string): Promise<any | undefined> {
    return getMissionPhase(this.collections, missionId, phaseId);
  }

  async updateMissionTask(missionId: string, taskId: string, update: any): Promise<any> {
    return updateMissionTask(this.collections, missionId, taskId, update);
  }

  async getMissionTask(missionId: string, taskId: string): Promise<any | undefined> {
    return getMissionTask(this.collections, missionId, taskId);
  }

  async appendMissionEvent(missionId: string, event: any): Promise<any> {
    return appendMissionEvent(this.collections, missionId, event);
  }

  async listMissionEvents(missionId: string, options?: { type?: string; omitAmendmentPlan?: boolean }): Promise<any[]> {
    return listMissionEvents(this.collections, missionId, options);
  }
}

export { MAX_VECTOR_DIM } from './mongo-store/serialization';
