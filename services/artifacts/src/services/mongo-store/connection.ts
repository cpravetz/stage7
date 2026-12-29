import { Collection, ObjectId, MongoClientOptions, Db } from 'mongodb';
import { ConnectMongoOptions, MongoBaseStore } from '@stage7/shared';
import { logger } from '@stage7/shared';
import { PersistenceDocument, MissionState, MissionRecoveryLease, AgentState, AgentExecutionCheckpoint, VectorUpsertMeta } from '../../types';
import { AssistantDefinition, AssistantTemplate, AssistantRuntimeConfig } from '@stage7/shared';
import { VectorDoc, StoredBrainLogRecord, StoredBrainPerformanceMetric } from './serialization';

const MONGO_SERVER_SELECTION_TIMEOUT_MS = Number(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS) || 5000;

export interface MongoCollections {
  documents: Collection<PersistenceDocument>;
  brainLogs: Collection<StoredBrainLogRecord>;
  brainPerformanceMetrics: Collection<StoredBrainPerformanceMetric>;
  missions: Collection<MissionState & { _id?: string }>;
  missionRecoveryLeases: Collection<MissionRecoveryLease & { _id?: string }>;
  agents: Collection<AgentState & { _id?: string }>;
  executionCheckpoints: Collection<AgentExecutionCheckpoint & { _id?: string }>;
  vectors: Collection<VectorDoc>;
  assistants: Collection<AssistantDefinition & { _id?: string }>;
  assistantRuntimes: Collection<AssistantRuntimeConfig & { _id?: string }>;
  assistantTemplates: Collection<AssistantTemplate & { _id?: string }>;
  missionPlans: Collection<{ missionId: string; plan: any }>;
  missionPhases: Collection<any>;
  missionTasks: Collection<any>;
  missionEvents: Collection<any>;
}

export function createCollections(db: Db): MongoCollections {
  return {
    documents: db.collection<PersistenceDocument>('documents'),
    brainLogs: db.collection<StoredBrainLogRecord>('brainLogs'),
    brainPerformanceMetrics: db.collection<StoredBrainPerformanceMetric>('brainPerformanceMetrics'),
    missions: db.collection<MissionState & { _id?: string }>('missions'),
    missionRecoveryLeases: db.collection<MissionRecoveryLease & { _id?: string }>('missionRecoveryLeases'),
    agents: db.collection<AgentState & { _id?: string }>('agents'),
    executionCheckpoints: db.collection<AgentExecutionCheckpoint & { _id?: string }>('executionCheckpoints'),
    vectors: db.collection<VectorDoc>('vectors'),
    assistants: db.collection<AssistantDefinition & { _id?: string }>('assistants'),
    assistantRuntimes: db.collection<AssistantRuntimeConfig & { _id?: string }>('assistantRuntimes'),
    assistantTemplates: db.collection<AssistantTemplate & { _id?: string }>('assistantTemplates'),
    missionPlans: db.collection<{ missionId: string; plan: any }>('missionPlans'),
    missionPhases: db.collection<any>('missionPhases'),
    missionTasks: db.collection<any>('missionTasks'),
    missionEvents: db.collection<any>('missionEvents'),
  };
}

export async function initializeIndexes(collections: MongoCollections): Promise<void> {
  await collections.documents.dropIndex('id_1').catch(() => undefined);
  await collections.documents.createIndex({ tenantId: 1, userId: 1, collection: 1, id: 1 }, { unique: true });
  // By-id reads/writes filter on `id` first (optionally plus tenantId/userId).
  // The unique index above leads with tenantId, so an id-only lookup cannot use
  // it and Mongo falls back to a COLLSCAN of the whole collection. This index
  // serves every idQuery shape from the `id` prefix; it is non-unique because a
  // third-party id may legitimately exist in more than one tenant.
  await collections.documents.createIndex({ id: 1, tenantId: 1, userId: 1 });
  await collections.brainLogs.createIndex({ timestamp: -1, _id: -1 });
  await collections.missions.createIndex({ missionId: 1 }, { unique: true });
  await collections.missionRecoveryLeases.createIndex({ missionId: 1 }, { unique: true });
  await collections.agents.createIndex({ agentId: 1 }, { unique: true });
  await collections.executionCheckpoints.createIndex({ agentId: 1, taskId: 1 }, { unique: true });
  await collections.assistants.createIndex({ id: 1 }, { unique: true });
  await collections.assistantTemplates.createIndex({ id: 1 }, { unique: true });
  await collections.missionPlans.createIndex({ missionId: 1 }, { unique: true });
  await collections.missionPhases.createIndex({ missionId: 1, id: 1 }, { unique: true });
  await collections.missionTasks.createIndex({ missionId: 1, taskId: 1 }, { unique: true });
  await collections.missionEvents.createIndex({ missionId: 1, timestamp: 1 });
  await collections.missionEvents.createIndex({ missionId: 1, fingerprint: 1, timestamp: 1 });
}

export class MongoStoreConnection extends MongoBaseStore {
  protected readonly storeName = 'MongoStore';

  protected override connectOptions(): ConnectMongoOptions {
    return {
      clientOptions: { serverSelectionTimeoutMS: MONGO_SERVER_SELECTION_TIMEOUT_MS },
      connectTimeoutMs: null,
    };
  }

  protected async initialize(): Promise<void> {
    const db = this.db!;
    const collections = createCollections(db);
    await initializeIndexes(collections);
    logger.info({ uri: this.settings!.uri, db: this.settings!.dbName }, 'MongoStore connected');
  }

  override async disconnect(): Promise<void> {
    await super.disconnect();
  }
}
