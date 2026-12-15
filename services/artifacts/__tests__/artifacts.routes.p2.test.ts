import request from 'supertest';
import express from 'express';
import { createHash } from 'node:crypto';
import documentRoutes from '../src/routes/documents';
import missionRoutes from '../src/routes/missions';
import brainPersistenceRoutes from '../src/routes/brainPersistence';
import { artifactsService } from '../src/services/ArtifactsService';
import { InMemoryStore } from './InMemoryStore';
import { MongoStore } from '../src/services/MongoStore';
import Storage from '../src/services/Storage';

function mockArtifactsService(store: InMemoryStore): void {
  jest.spyOn(artifactsService, 'ready').mockResolvedValue();
  jest.spyOn(artifactsService, 'isDurable').mockReturnValue(true);
  jest.spyOn(artifactsService, 'createDocument').mockImplementation((document) => store.createDocument(document));
  jest.spyOn(artifactsService, 'getDocument').mockImplementation((id) => store.getDocument(id));
  jest.spyOn(artifactsService, 'updateDocument').mockImplementation((id, updates) => store.updateDocument(id, updates));
  jest.spyOn(artifactsService, 'deleteDocument').mockImplementation((id) => store.deleteDocument(id));
  jest.spyOn(artifactsService, 'saveMissionState').mockImplementation((state) => store.saveMissionState(state));
  jest.spyOn(artifactsService, 'getMissionState').mockImplementation((id) => store.getMissionState(id));
  jest.spyOn(artifactsService, 'listMissionStates').mockImplementation((tenantId) => store.listMissionStates(tenantId));
  jest.spyOn(artifactsService, 'claimMissionRecoveryLease')
    .mockImplementation((missionId, ownerId, expiresAt, now) => store.claimMissionRecoveryLease(missionId, ownerId, expiresAt, now));
  jest.spyOn(artifactsService, 'renewMissionRecoveryLease')
    .mockImplementation((missionId, ownerId, expiresAt) => store.renewMissionRecoveryLease(missionId, ownerId, expiresAt));
  jest.spyOn(artifactsService, 'releaseMissionRecoveryLease')
    .mockImplementation((missionId, ownerId) => store.releaseMissionRecoveryLease(missionId, ownerId));
  jest.spyOn(artifactsService, 'deleteMissionState').mockImplementation((id) => store.deleteMissionState(id));
  jest.spyOn(artifactsService, 'saveMissionPlan').mockImplementation((id, plan) => store.saveMissionPlan(id, plan));
  jest.spyOn(artifactsService, 'getMissionPlan').mockImplementation((id) => store.getMissionPlan(id));
  jest.spyOn(artifactsService, 'updateMissionPhase')
    .mockImplementation((missionId, phaseId, update) => store.updateMissionPhase(missionId, phaseId, update));
  jest.spyOn(artifactsService, 'getMissionPhase')
    .mockImplementation((missionId, phaseId) => store.getMissionPhase(missionId, phaseId));
  jest.spyOn(artifactsService, 'updateMissionTask')
    .mockImplementation((missionId, taskId, update) => store.updateMissionTask(missionId, taskId, update));
  jest.spyOn(artifactsService, 'getMissionTask')
    .mockImplementation((missionId, taskId) => store.getMissionTask(missionId, taskId));
  jest.spyOn(artifactsService, 'appendMissionEvent')
    .mockImplementation((missionId, event) => store.appendMissionEvent(missionId, event));
  jest.spyOn(artifactsService, 'listMissionEvents').mockImplementation((id, options) => store.listMissionEvents(id, options));
  jest.spyOn(artifactsService, 'listPendingApprovals').mockImplementation(() => store.listPendingApprovals());
  jest.spyOn(artifactsService, 'appendBrainLog').mockImplementation((entry) => store.appendBrainLog(entry));
  jest.spyOn(artifactsService, 'listBrainLogs').mockImplementation((limit) => store.listBrainLogs(limit));
  jest.spyOn(artifactsService, 'saveBrainPerformanceMetric')
    .mockImplementation((metric) => store.saveBrainPerformanceMetric(metric));
  jest.spyOn(artifactsService, 'listBrainPerformanceMetrics')
    .mockImplementation(() => store.listBrainPerformanceMetrics());
  jest.spyOn(artifactsService, 'clearBrainPerformanceMetrics').mockImplementation(() => store.clearBrainPerformanceMetrics());
}

function firstId(store: InMemoryStore, event: any): Promise<string | undefined> {
  return store.listMissionEvents('mission-ide').then((events) =>
    events.find((stored) => stored.fingerprint === missionEventFingerprint(store, 'mission-ide', event))?.id,
  );
}
function missionEventFingerprint(_store: InMemoryStore, missionId: string, event: any): string {
  // Mirrors the private fingerprint in MongoStore for assertion purposes only.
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
    JSON.stringify(content),
  ].join('|');
  return createHash('sha256').update(payload).digest('hex');
}
describe('mission event retrieval', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stores amendments without duplicate plans while returning the live plan', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/artifacts/missions', missionRoutes);
    const store = new InMemoryStore();
    mockArtifactsService(store);
    const plan = { phases: [{ id: 'phase-1', tasks: [{ id: 'task-1' }] }] };

    const response = await request(app).post('/api/artifacts/missions/m1/events').send({
      type: 'phase_plan_amended', timestamp: 100, data: { phaseId: 'phase-1', plan },
    }).expect(201);
    expect(response.body.data.plan).toEqual(plan);
    const events = await store.listMissionEvents('m1');
    expect(events[0].data).toEqual({ phaseId: 'phase-1' });
  });

  it('retains the review explanation when mission events are reloaded', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/artifacts/missions', missionRoutes);
    mockArtifactsService(new InMemoryStore());
    const base = '/api/artifacts/missions/review-mission';
    await request(app).post(`${base}/events`).send({
      type: 'mission_needs_review', timestamp: 100,
      data: { reviewStatus: 'awaiting_review', gaps: ['The endpoint is not configured.'] },
    }).expect(201);
    const response = await request(app).get(`${base}/events`).expect(200);
    expect(response.body.events).toContainEqual(expect.objectContaining({
      type: 'mission_needs_review',
      data: expect.objectContaining({ gaps: ['The endpoint is not configured.'] }),
    }));
  });

  it('omits historical amendment plans from the feed without removing stored data or other plans', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/artifacts/missions', missionRoutes);
    const store = new InMemoryStore();
    mockArtifactsService(store);
    const base = '/api/artifacts/missions/mission-event-plans';
    const plan = { phases: [{ id: 'phase-1', tasks: [] }] };
    await store.appendMissionEvent('mission-event-plans', { type: 'plan_generated', timestamp: 1, data: { plan } });
    await store.appendMissionEvent('mission-event-plans', {
      type: 'phase_plan_amended', timestamp: 2, data: { phaseId: 'phase-1', plan },
    });
    await store.appendMissionEvent('mission-event-plans', {
      type: 'task_completed', timestamp: 3, data: { artifacts: [{ name: 'result.txt', content: 'result' }] },
    });

    const feed = await request(app).get(`${base}/events`).expect(200);
    expect(feed.body.events[0].data.plan).toEqual(plan);
    expect(feed.body.events[1].data).toEqual({ phaseId: 'phase-1' });
    expect((await store.listMissionEvents('mission-event-plans'))[1].data.plan).toEqual(plan);
    const artifacts = await request(app).get(`${base}/artifacts`).expect(200);
    expect(artifacts.body.artifacts).toEqual([expect.objectContaining({ name: 'result.txt' })]);
  });

  it('filters artifact reads and projects amendment plans in Mongo before loading events', async () => {
    const store = new MongoStore();
    const toArray = jest.fn().mockResolvedValue([]);
    const sort = jest.fn().mockReturnValue({ toArray });
    const find = jest.fn().mockReturnValue({ sort });
    const aggregate = jest.fn().mockReturnValue({ toArray });
    Object.defineProperty(store, 'missionEvents', { value: { find, aggregate } });

    await store.listMissionEvents('m1', { type: 'task_completed' });
    expect(find).toHaveBeenCalledWith({ missionId: 'm1', type: 'task_completed' });
    await store.listMissionEvents('m1', { omitAmendmentPlan: true });
    expect(aggregate).toHaveBeenCalledWith([
      { $match: { missionId: 'm1' } },
      { $sort: { timestamp: 1 } },
      { $set: { 'data.plan': { $cond: [{ $eq: ['$type', 'phase_plan_amended'] }, '$$REMOVE', '$data.plan'] } } },
    ]);
  });
});
