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

describe('Artifacts Routes', () => {
  let app: express.Application;
  let routeStore: InMemoryStore;

  beforeEach(() => {
    jest.restoreAllMocks();
    routeStore = new InMemoryStore();
    mockArtifactsService(routeStore);
    app = express();
    app.use(express.json());
    app.use('/api/artifacts/documents', documentRoutes);
    app.use('/api/artifacts/brain', brainPersistenceRoutes);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should create a document via API', async () => {
    const response = await request(app)
      .post('/api/artifacts/documents')
      .send({
        id: 'api-doc-1',
        tenantId: 'tenant-1',
        collection: 'test',
        data: { name: 'API Test' },
      });

    expect(response.status).toBe(201);
    expect(response.body.id).toBe('api-doc-1');
  });

  it('should retrieve a document via API', async () => {
    await request(app)
      .post('/api/artifacts/documents')
      .send({
        id: 'api-doc-2',
        tenantId: 'tenant-1',
        collection: 'test',
        data: { name: 'API Test 2' },
      });

    const response = await request(app).get('/api/artifacts/documents/api-doc-2');
    expect(response.status).toBe(200);
    expect(response.body.data.name).toBe('API Test 2');
  });

  it('should return 404 for missing document', async () => {
    const response = await request(app).get('/api/artifacts/documents/missing');
    expect(response.status).toBe(404);
  });

  it('migrates legacy Brain history into the dedicated log store', async () => {
    await artifactsService.createDocument({
      id: 'brain-log-history',
      tenantId: 'system',
      collection: 'brain-history',
      data: {
        entries: [
          { timestamp: '2026-01-02T00:00:00.000Z', type: 'completion' },
          { timestamp: '2026-01-01T00:00:00.000Z', type: 'error' },
        ],
      },
    });

    const response = await request(app).get('/api/artifacts/brain/logs');

    expect(response.status).toBe(200);
    expect(response.body.entries).toEqual([
      { timestamp: '2026-01-02T00:00:00.000Z', type: 'completion' },
      { timestamp: '2026-01-01T00:00:00.000Z', type: 'error' },
    ]);
    expect(await artifactsService.getDocument('brain-log-history')).toBeUndefined();
  });

  it('migrates legacy Brain metrics into per-model records', async () => {
    await request(app).delete('/api/artifacts/brain/performance-metrics').expect(204);
    await artifactsService.createDocument({
      id: 'model-performance-metrics',
      tenantId: 'system',
      collection: 'brain-performance-metrics',
      data: {
        'provider-a:model-a': {
          model: 'model-a',
          provider: 'provider-a',
          totalRequests: 7,
        },
      },
    });

    const response = await request(app).get('/api/artifacts/brain/performance-metrics');

    expect(response.status).toBe(200);
    expect(response.body.metrics).toEqual([
      { model: 'model-a', provider: 'provider-a', totalRequests: 7 },
    ]);
    expect(await artifactsService.getDocument('model-performance-metrics')).toBeUndefined();
  });

  it('rejects Brain writes when MongoDB is required but unavailable', async () => {
    jest.spyOn(artifactsService, 'isDurable').mockReturnValue(false);
    await request(app)
      .post('/api/artifacts/brain/logs')
      .send({ timestamp: '2026-01-02T00:00:00.000Z', type: 'completion' })
      .expect(503);
  });
});

describe('MongoStore state upserts', () => {
  it('stores Brain logs as append-only records and metrics as individual model records', async () => {
    const store = new MongoStore();
    const entry = { timestamp: '2026-01-02T00:00:00.000Z', type: 'completion' };
    const metric = { provider: 'provider-a', model: 'model-a', totalRequests: 1 };
    const insertOne = jest.fn().mockResolvedValue({});
    const deleteMany = jest.fn().mockResolvedValue({});
    const replaceOne = jest.fn().mockResolvedValue({});
    const cursor = {
      sort: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      toArray: jest.fn().mockResolvedValue([]),
    };
    const find = jest.fn().mockReturnValue(cursor);
    Object.defineProperty(store, 'brainLogs', { value: { insertOne, find, deleteMany } });
    Object.defineProperty(store, 'brainPerformanceMetrics', { value: { replaceOne } });

    await store.appendBrainLog(entry);
    await store.saveBrainPerformanceMetric(metric);

    expect(insertOne).toHaveBeenCalledWith(entry);
    expect(find).toHaveBeenCalledWith({}, { projection: { _id: 1 } });
    expect(replaceOne).toHaveBeenCalledWith(
      { _id: JSON.stringify(['provider-a', 'model-a']) },
      { ...metric, _id: JSON.stringify(['provider-a', 'model-a']) },
      { upsert: true },
    );
  });

  it('saves a document that is written again under the same id', async () => {
    // Settings such as llm-config are written repeatedly under one id. An
    // insert would fail with a duplicate key error and drop every change
    // after the first one.
    const store = new MongoStore();
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    const findOne = jest.fn().mockResolvedValue({ id: 'llm-config', createdAt });
    const replaceOne = jest.fn().mockResolvedValue({ matchedCount: 1 });
    const insertOne = jest.fn();
    Object.defineProperty(store, 'documents', { value: { findOne, replaceOne, insertOne } });

    await store.createDocument({
      id: 'llm-config',
      tenantId: 'system',
      collection: 'settings',
      data: { freeModelsOnly: false },
    });
    const second = await store.createDocument({
      id: 'llm-config',
      tenantId: 'system',
      collection: 'settings',
      data: { freeModelsOnly: true },
    });

    expect(insertOne).not.toHaveBeenCalled();
    expect(replaceOne).toHaveBeenCalledTimes(2);
    expect(second.data).toEqual({ freeModelsOnly: true });
    expect(second.createdAt).toEqual(createdAt);
  });

  it('preserves completed task results when replacing a mission plan', async () => {
    const store = new MongoStore();
    const existingPlan = {
      phases: [{
        id: 'phase-1',
        tasks: [{
          id: 'task-1',
          status: 'completed',
          output: 'Stored task output',
          artifacts: [{ name: 'report' }],
          completedAt: 123,
        }],
      }],
    };
    const storedTasks = [{
      taskId: 'task-1',
      status: 'completed',
      output: 'Stored task output',
      artifacts: [{ name: 'report' }],
      completedAt: 123,
    }];
    const replaceOne = jest.fn().mockResolvedValue({ matchedCount: 1 });
    Object.defineProperty(store, 'missionPlans', {
      value: {
        findOne: jest.fn().mockResolvedValue({ plan: existingPlan }),
        replaceOne,
      },
    });
    Object.defineProperty(store, 'missionTasks', {
      value: { find: jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue(storedTasks) }) },
    });

    const nextPlan = {
      phases: [{
        id: 'phase-1',
        tasks: [
          { id: 'task-1', status: 'pending', title: 'Existing task' },
          { id: 'phase-1-amendment-1', status: 'pending', title: 'New task' },
        ],
      }],
    };
    const savedPlan = await store.saveMissionPlan('mission-amended', nextPlan);

    expect(savedPlan.phases[0].tasks).toEqual([
      expect.objectContaining({
        id: 'task-1',
        status: 'completed',
        output: 'Stored task output',
        artifacts: [{ name: 'report' }],
        completedAt: 123,
      }),
      expect.objectContaining({ id: 'phase-1-amendment-1', status: 'pending' }),
    ]);
    expect(replaceOne).toHaveBeenCalledWith(
      { missionId: 'mission-amended' },
      { missionId: 'mission-amended', plan: savedPlan },
      { upsert: true },
    );
  });

  it('matches mission state replacements by their stable Mongo id', async () => {
    const store = new MongoStore();
    const replaceOne = jest.fn().mockResolvedValue({ matchedCount: 1 });
    Object.defineProperty(store, 'missions', { value: { replaceOne } });
    const state = {
      missionId: 'mission-stable-id',
      tenantId: 'tenant-1',
      assistantId: 'assistant-1',
      status: 'running' as const,
      currentStep: 0,
      totalSteps: 1,
      history: [],
      input: { prompt: 'test' },
      startedAt: new Date(),
    };

    await store.saveMissionState(state);

    expect(replaceOne).toHaveBeenCalledWith(
      { _id: state.missionId },
      expect.objectContaining({ _id: state.missionId }),
      { upsert: true },
    );
  });

  it('matches agent state replacements by their stable Mongo id', async () => {
    const store = new MongoStore();
    const replaceOne = jest.fn().mockResolvedValue({ matchedCount: 1 });
    Object.defineProperty(store, 'agents', { value: { replaceOne } });
    const state = {
      agentId: 'agent-stable-id',
      tenantId: 'tenant-1',
      missionId: 'mission-1',
      status: 'running' as const,
      context: {},
      artifacts: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await store.saveAgentState(state);

    expect(replaceOne).toHaveBeenCalledWith(
      { _id: state.agentId },
      expect.objectContaining({ _id: state.agentId }),
      { upsert: true },
    );
  });
});

describe('mission event append idempotency', () => {
  const baseEvent = {
    type: 'user_input_resolved',
    timestamp: 1_700_000_000_000,
    data: {
      missionId: 'mission-ide',
      phaseId: 'phase-1',
      taskId: 'task-1',
      response: 'smtp_host: smtp.example.com',
    },
  };

  it('coalesces an identical event re-appended within the dedup window', async () => {
    const store = new InMemoryStore();
    const first = await store.appendMissionEvent('mission-ide', baseEvent);
    const second = await store.appendMissionEvent('mission-ide', { ...baseEvent, timestamp: baseEvent.timestamp + 5_000 });

    expect(second.id).toBe(first.id);
    expect(second.fingerprint).toBe(first.fingerprint);
    const stored = await store.listMissionEvents('mission-ide');
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe(first.id);
  });

  it('keeps distinct events for different content', async () => {
    const store = new InMemoryStore();
    const first = await store.appendMissionEvent('mission-ide', baseEvent);
    const second = await store.appendMissionEvent('mission-ide', {
      ...baseEvent,
      data: { ...baseEvent.data, response: 'smtp_host: mail.example.com' },
      timestamp: baseEvent.timestamp + 5_000,
    });

    expect(second.id).not.toBe(first.id);
    const stored = await store.listMissionEvents('mission-ide');
    expect(stored).toHaveLength(2);
    expect(stored.map((stored) => stored.id)).toContain(first.id);
    expect(stored.map((stored) => stored.id)).toContain(second.id);
  });

  it('re-appends the same logical event after the dedup window expires', async () => {
    const store = new InMemoryStore();
    await store.appendMissionEvent('mission-ide', baseEvent);
    const later = { ...baseEvent, timestamp: baseEvent.timestamp + 11 * 60 * 1000 };
    const second = await store.appendMissionEvent('mission-ide', later);

    expect(second.id).not.toBe(await firstId(store, baseEvent));
    const stored = await store.listMissionEvents('mission-ide');
    expect(stored).toHaveLength(2);
  });

  it('does not coalesce events for a different mission or type', async () => {
    const store = new InMemoryStore();
    await store.appendMissionEvent('mission-ide', baseEvent);
    await store.appendMissionEvent('mission-other', baseEvent);
    await store.appendMissionEvent('mission-ide', { ...baseEvent, type: 'mission_resumed' });

    const stored = await store.listMissionEvents('mission-ide');
    expect(stored).toHaveLength(2);
  });

  it('returns the persisted single id through the events API for duplicate appends', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/artifacts/missions', missionRoutes);
    mockArtifactsService(new InMemoryStore());
    const base = '/api/artifacts/missions/mission-idempotent-api';

    const first = await request(app).post(`${base}/events`).send(baseEvent).expect(201);
    const second = await request(app).post(`${base}/events`).send({ ...baseEvent, timestamp: baseEvent.timestamp + 5_000 }).expect(201);

    expect(second.body.id).toBe(first.body.id);
    const response = await request(app).get(`${base}/events`).expect(200);
    expect(response.body.events).toHaveLength(1);
    expect(response.body.events[0].id).toBe(first.body.id);
  });
});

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