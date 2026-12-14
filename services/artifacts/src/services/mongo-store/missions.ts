import { Collection } from 'mongodb';
import { MissionState, MissionRecoveryLease } from '../../types';
import { MongoCollections } from './connection';
import { stripMongoId, ownerFilter, missionEventFingerprint } from './serialization';
import { logger } from '@stage7/shared';
import { preserveCompletedMissionTaskResults } from '../../services/missionPlanPersistence';

export async function saveMissionState(
  collections: MongoCollections,
  state: MissionState
): Promise<void> {
  const doc = { ...state, _id: state.missionId } as any;
  await collections.missions.replaceOne({ _id: state.missionId } as any, doc, { upsert: true });
  logger.debug({ missionId: state.missionId, status: state.status }, 'Mission state saved');
}

export async function getMissionState(
  collections: MongoCollections,
  missionId: string,
  tenantId?: string,
  owner?: string
): Promise<MissionState | undefined> {
  const query: Record<string, unknown> = { missionId };
  if (tenantId) query.tenantId = tenantId;
  if (owner) Object.assign(query, ownerFilter(owner));
  const result = await collections.missions.findOne(query as any);
  return result ? stripMongoId<MissionState>(result) : undefined;
}

export async function listMissionStates(
  collections: MongoCollections,
  tenantId?: string,
  owner?: string
): Promise<MissionState[]> {
  const query: Record<string, unknown> = { ...(tenantId ? { tenantId } : {}), ...(owner ? ownerFilter(owner) : {}) };
  const results = await collections.missions.find(query).toArray();
  return results.map((r) => stripMongoId<MissionState>(r));
}

export async function missionOwnedBy(
  collections: MongoCollections,
  missionId: string,
  tenantId?: string,
  owner?: string
): Promise<boolean> {
  if (!tenantId && !owner) return true;
  const query: Record<string, unknown> = { missionId };
  if (tenantId) query.tenantId = tenantId;
  if (owner) Object.assign(query, ownerFilter(owner));
  const result = await collections.missions.findOne(query as any, { projection: { _id: 1 } });
  return Boolean(result);
}

export async function claimMissionRecoveryLease(
  collections: MongoCollections,
  missionId: string,
  ownerId: string,
  expiresAt: Date,
  now: Date
): Promise<boolean> {
  try {
    const result = await collections.missionRecoveryLeases.updateOne(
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

export async function renewMissionRecoveryLease(
  collections: MongoCollections,
  missionId: string,
  ownerId: string,
  expiresAt: Date
): Promise<boolean> {
  const result = await collections.missionRecoveryLeases.updateOne(
    { missionId, ownerId } as any,
    { $set: { expiresAt } },
  );
  return result.modifiedCount > 0;
}

export async function releaseMissionRecoveryLease(
  collections: MongoCollections,
  missionId: string,
  ownerId: string
): Promise<boolean> {
  const result = await collections.missionRecoveryLeases.deleteOne({ missionId, ownerId } as any);
  return result.deletedCount > 0;
}

export async function deleteMissionState(
  collections: MongoCollections,
  missionId: string
): Promise<void> {
  await collections.missions.deleteOne({ missionId } as any);
  await collections.missionRecoveryLeases.deleteOne({ missionId } as any);
  await collections.missionPlans.deleteMany({ missionId } as any);
  await collections.missionPhases.deleteMany({ missionId } as any);
  await collections.missionTasks.deleteMany({ missionId } as any);
  await collections.missionEvents.deleteMany({ missionId } as any);
}

export async function listPendingApprovals(
  collections: MongoCollections,
  tenantId?: string,
  owner?: string
): Promise<Array<{ missionId: string; phaseId: string; phaseName: string; question: string; assistantId?: string; tasks?: Array<{ id: string; title: string; status: string; artifacts?: any[] }> }>> {
  const docs = await collections.missionPlans.find({}).toArray();
  const result: Array<{ missionId: string; phaseId: string; phaseName: string; question: string; assistantId?: string; tasks?: Array<{ id: string; title: string; status: string; artifacts?: any[] }> }> = [];
  for (const doc of docs) {
    const phases = (doc.plan && Array.isArray(doc.plan.phases)) ? doc.plan.phases : [];
    const missionQuery: Record<string, unknown> = { missionId: doc.missionId };
    if (tenantId) missionQuery.tenantId = tenantId;
    if (owner) missionQuery.createdBy = owner;
    const mission = await collections.missions.findOne(missionQuery as any);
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

export async function saveMissionPlan(
  collections: MongoCollections,
  missionId: string,
  plan: any
): Promise<any> {
  const [existing, storedTasks] = await Promise.all([
    collections.missionPlans.findOne({ missionId }),
    collections.missionTasks.find({ missionId }).toArray(),
  ]);
  const mergedPlan = preserveCompletedMissionTaskResults(existing?.plan, plan, storedTasks);
  await collections.missionPlans.replaceOne({ missionId }, { missionId, plan: mergedPlan }, { upsert: true });
  return mergedPlan;
}

export async function getMissionPlan(
  collections: MongoCollections,
  missionId: string
): Promise<any | undefined> {
  const result = await collections.missionPlans.findOne({ missionId });
  return result?.plan;
}

export async function updateMissionPhase(
  collections: MongoCollections,
  missionId: string,
  phaseId: string,
  update: any
): Promise<any> {
  const existing = await collections.missionPhases.findOne({ missionId, id: phaseId });
  const merged = { ...(existing || { id: phaseId, missionId, phaseId }), ...update, id: phaseId, missionId, updatedAt: Date.now(), phaseId };
  await collections.missionPhases.replaceOne({ missionId, id: phaseId }, merged, { upsert: true });

  const planResult = await collections.missionPlans.findOne({ missionId });
  if (planResult?.plan && Array.isArray(planResult.plan.phases)) {
    const newPhases = planResult.plan.phases.map((p: any) =>
      p.id === phaseId ? { ...p, ...update } : p
    );
    await collections.missionPlans.replaceOne({ missionId }, { missionId, plan: { ...planResult.plan, phases: newPhases } }, { upsert: true });
  }

  return merged;
}

export async function getMissionPhase(
  collections: MongoCollections,
  missionId: string,
  phaseId: string
): Promise<any | undefined> {
  const result = await collections.missionPhases.findOne({ missionId, id: phaseId });
  return result;
}

export async function updateMissionTask(
  collections: MongoCollections,
  missionId: string,
  taskId: string,
  update: any
): Promise<any> {
  const existing = await collections.missionTasks.findOne({ missionId, taskId });
  const merged = { ...(existing || { id: taskId, taskId, missionId }), ...update, id: taskId, taskId, missionId, updatedAt: Date.now() };
  await collections.missionTasks.replaceOne({ missionId, taskId }, merged, { upsert: true });

  const planResult = await collections.missionPlans.findOne({ missionId });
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
    await collections.missionPlans.replaceOne({ missionId }, { missionId, plan: { ...planResult.plan, phases: newPhases } }, { upsert: true });
  }

  return merged;
}

export async function getMissionTask(
  collections: MongoCollections,
  missionId: string,
  taskId: string
): Promise<any | undefined> {
  const result = await collections.missionTasks.findOne({ missionId, taskId });
  return result;
}

const EVENT_DEDUP_WINDOW_MS = 10 * 60 * 1000;

export async function appendMissionEvent(
  collections: MongoCollections,
  missionId: string,
  event: any
): Promise<any> {
  const now = event.timestamp || Date.now();
  const fingerprint = missionEventFingerprint(missionId, event);
  const id = event.id || `event:${missionId}|${fingerprint}|${now}`;

  try {
    const existing = await collections.missionEvents.findOne(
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
  await collections.missionEvents.insertOne(e);
  return e;
}

export async function listMissionEvents(
  collections: MongoCollections,
  missionId: string,
  options?: { type?: string; omitAmendmentPlan?: boolean }
): Promise<any[]> {
  const filter = { missionId, ...(options?.type ? { type: options.type } : {}) };
  if (options?.omitAmendmentPlan) {
    return collections.missionEvents.aggregate([
      { $match: filter },
      { $sort: { timestamp: 1 } },
      { $set: { 'data.plan': { $cond: [{ $eq: ['$type', 'phase_plan_amended'] }, '$$REMOVE', '$data.plan'] } } },
    ]).toArray();
  }
  return collections.missionEvents.find(filter).sort({ timestamp: 1 }).toArray();
}
