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

describe('InMemoryStore (part 2)', () => {
  let service: InMemoryStore;
  beforeEach(() => {
    service = new InMemoryStore();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
describe('missions', () => {
    beforeEach(() => mockArtifactsService(new InMemoryStore()));
    it('deduplicates mirrored artifact records while preserving deliverables and explicit versions', async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/artifacts/missions', missionRoutes);
      const base = '/api/artifacts/missions/mission-artifact-lineage';
      const firstVersion = {
        id: 'budget-v1',
        artifactId: 'budget-logical-id',
        version: 1,
        name: 'Budget.xlsx',
        mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        contentEncoding: 'base64',
        content: 'AAECAw==',
      };
      const secondVersion = {
        ...firstVersion,
        id: 'budget-v2',
        version: 2,
        content: 'BAUGBw==',
      };

      await request(app).put(`${base}/plan`).send({
        phases: [{
          id: 'phase-1',
          status: 'pending',
          tasks: [{
            id: 'phase-1-task-1',
            expectedArtifacts: ['Budget.xlsx'],
            artifacts: [firstVersion, secondVersion],
          }],
        }],
      }).expect(200);
      await request(app).put(`${base}/tasks/phase-1-task-1`).send({
        status: 'completed',
        artifacts: [firstVersion, secondVersion],
      }).expect(200);
      await request(app).post('/api/artifacts/missions').send({
        missionId: 'mission-artifact-lineage',
        tenantId: 'tenant-1',
        assistantId: 'assistant-1',
        status: 'completed',
        currentStep: 1,
        totalSteps: 1,
        history: [],
        input: {},
        output: {
          outputs: {
            phases: [{
              phaseId: 'phase-1',
              tasks: [{
                taskId: 'phase-1-task-1',
                status: 'completed',
                artifacts: [firstVersion, secondVersion],
              }],
            }],
          },
        },
        startedAt: new Date().toISOString(),
      }).expect(201);

      const response = await request(app).get(`${base}/artifacts`).expect(200);
      expect(response.body.artifacts).toHaveLength(2);
      expect(response.body.artifacts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: 'budget-v1',
          purpose: 'deliverable',
          isDeliverable: true,
          artifactId: 'budget-logical-id',
          version: 1,
          status: 'draft',
          contentEncoding: 'base64',
        }),
        expect.objectContaining({ id: 'budget-v2', version: 2 }),
      ]));
    });
    it('deduplicates the same artifact identity when mirrored content differs', async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/artifacts/missions', missionRoutes);
      const base = '/api/artifacts/missions/mission-artifact-content-refresh';
      await request(app).put(`${base}/plan`).send({
        phases: [{
          id: 'phase-1',
          name: 'Research',
          status: 'completed',
          tasks: [{
            id: 'phase-1-task-1',
            title: 'Write report',
            status: 'completed',
            expectedArtifacts: ['report.md'],
            artifacts: [{
              id: 'report-id',
              artifactId: 'report-lineage',
              name: 'report.md',
              content: 'Initial report content',
            }],
          }],
        }],
      }).expect(200);
      await request(app).put(`${base}/tasks/phase-1-task-1`).send({
        status: 'completed',
        artifacts: [{
          id: 'report-id',
          artifactId: 'report-lineage',
          name: 'report.md',
          content: 'Updated report content',
        }],
      }).expect(200);

      const response = await request(app).get(`${base}/artifacts`).expect(200);
      expect(response.body.artifacts).toHaveLength(1);
      expect(response.body.artifacts[0]).toMatchObject({
        id: 'report-id',
        artifactId: 'report-lineage',
        content: 'Updated report content',
      });
    });
    it('assigns phase-scoped lineage and latest-version metadata to matching planned deliverables', async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/artifacts/missions', missionRoutes);
      const base = '/api/artifacts/missions/mission-planned-lineage';
      await request(app).put(`${base}/plan`).send({
        phases: [
          {
            id: 'phase-1',
            name: 'Business planning',
            status: 'completed',
            tasks: [
              {
                id: 'phase-1-task-1',
                title: 'Draft budget',
                status: 'completed',
                completedAt: 1000,
                expectedArtifacts: ['Budget.xlsx'],
                artifacts: [{ id: 'budget-draft', name: 'Budget.xlsx', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', url: '/files/budget-draft' }],
              },
              {
                id: 'phase-1-task-2',
                title: 'Revise budget',
                status: 'completed',
                completedAt: 2000,
                expectedArtifacts: ['Budget.xlsx'],
                artifacts: [{ id: 'budget-revision', name: 'Budget.xlsx', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', url: '/files/budget-revision' }],
              },
            ],
          },
          {
            id: 'phase-2',
            name: 'Regional planning',
            status: 'completed',
            tasks: [{
              id: 'phase-2-task-1',
              title: 'Prepare regional budget',
              status: 'completed',
              expectedArtifacts: ['Budget.xlsx'],
              artifacts: [{ id: 'regional-budget', name: 'Budget.xlsx', url: '/files/regional-budget' }],
            }],
          },
        ],
      }).expect(200);
      await request(app).post(`${base}/events`).send({
        type: 'task_completed',
        timestamp: 3000,
        data: {
          phaseId: 'phase-1',
          taskId: 'phase-1-task-2',
          taskTitle: 'Revise budget',
          artifacts: [{
            name: 'Budget.xlsx',
            mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            url: '/files/budget-revision-2',
          }],
        },
      }).expect(201);

      const response = await request(app).get(`${base}/artifacts`).expect(200);
      const businessBudgets = response.body.artifacts.filter(
        (artifact: Record<string, unknown>) => artifact.phaseId === 'phase-1',
      );
      const regionalBudget = response.body.artifacts.find(
        (artifact: Record<string, unknown>) => artifact.phaseId === 'phase-2',
      );

      expect(businessBudgets).toHaveLength(3);
      expect(businessBudgets[0]).toMatchObject({
        artifactId: businessBudgets[2].artifactId,
        version: 1,
        isLatest: false,
        phaseName: 'Business planning',
      });
      expect(businessBudgets[1]).toMatchObject({
        artifactId: businessBudgets[0].artifactId,
        version: 2,
        isLatest: false,
      });
      expect(businessBudgets[2]).toMatchObject({
        artifactId: businessBudgets[0].artifactId,
        version: 3,
        isLatest: true,
        taskTitle: 'Revise budget',
        status: 'completed',
      });
      expect(regionalBudget.artifactId).not.toBe(businessBudgets[0].artifactId);
    });
    it('marks blocker text as a blocked execution outcome rather than a deliverable', async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/artifacts/missions', missionRoutes);
      const base = '/api/artifacts/missions/mission-blocked-output';

      await request(app).put(`${base}/plan`).send({
        phases: [{
          id: 'phase-1',
          tasks: [{
            id: 'phase-1-task-1',
            expectedArtifacts: ['Budget'],
            artifacts: [{ id: 'blocked-budget', name: 'Budget', content: '**Blocker:** Missing verified financial inputs.' }],
          }],
        }],
      }).expect(200);

      const response = await request(app).get(`${base}/artifacts`).expect(200);
      expect(response.body.artifacts).toEqual([
        expect.objectContaining({
          purpose: 'execution-outcome',
          status: 'blocked',
        }),
      ]);
    });
    it('stores uploaded binary bytes with their media type and encoding', async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/artifacts/missions', missionRoutes);
      const binary = Buffer.from([0, 255, 1, 128, 42]);
      jest.spyOn(Storage, 'uploadBufferToStorage').mockResolvedValue({});

      const response = await request(app)
        .post('/api/artifacts/missions/mission-binary/artifacts')
        .field('purpose', 'deliverable')
        .field('isDeliverable', 'true')
        .attach('file', binary, { filename: 'audio.wav', contentType: 'audio/wav' })
        .expect(201);

      expect(response.body.artifact).toEqual(expect.objectContaining({
        name: 'audio.wav',
        type: 'audio/wav',
        mediaType: 'audio/wav',
        contentEncoding: 'base64',
        content: binary.toString('base64'),
        purpose: 'deliverable',
        isDeliverable: true,
      }));
      expect(Storage.uploadBufferToStorage).toHaveBeenCalledWith(
        expect.stringContaining('audio.wav'),
        binary,
        'audio/wav',
      );
    });
    it('keeps raw tool payloads and execution traces out of the mission feed', async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/artifacts/missions', missionRoutes);
      const base = '/api/artifacts/missions/mission-feed-sanitized';

      await request(app).post(`${base}/events`).send({
        type: 'task_incomplete',
        timestamp: 1000,
        data: {
          phaseId: 'phase-1',
          taskId: 'phase-1-task-1',
          taskTitle: 'Send exact message payload',
          error: 'Task "Send exact message payload" did not complete a verified action outside the system. Steps that ran: __list_tools, __create_tool.',
          output: JSON.stringify({
            id: 'sms_sender',
            name: 'SMS Sender',
            type: 'code',
            entrypoint: 'index.js',
            sourceCode: 'const input = __tool_input;',
          }),
        },
      }).expect(201);

      const response = await request(app).get(`${base}/events`).expect(200);
      const event = response.body.events.find((entry: any) => entry.type === 'task_incomplete');
      const serialized = JSON.stringify(event);

      expect(serialized).not.toContain('sms_sender');
      expect(serialized).not.toContain('sourceCode');
      expect(serialized).not.toContain('Steps that ran');
      expect(event.data.output).toBeUndefined();
    });
    it('coordinates recovery leases and allows takeover after expiration', async () => {
      const store = new InMemoryStore();
      const now = new Date('2025-01-01T00:00:00Z');
      const expiresAt = new Date(now.getTime() + 30_000);
      const claims = await Promise.all([
        store.claimMissionRecoveryLease('mission-lease', 'owner-a', expiresAt, now),
        store.claimMissionRecoveryLease('mission-lease', 'owner-b', expiresAt, now),
      ]);

      expect(claims).toEqual([true, false]);
      expect(await store.renewMissionRecoveryLease(
        'mission-lease',
        'owner-b',
        new Date(now.getTime() + 60_000),
      )).toBe(false);
      expect(await store.releaseMissionRecoveryLease('mission-lease', 'owner-b')).toBe(false);
      expect(await store.claimMissionRecoveryLease(
        'mission-lease',
        'owner-b',
        new Date(now.getTime() + 90_000),
        expiresAt,
      )).toBe(true);
      expect(await store.releaseMissionRecoveryLease('mission-lease', 'owner-a')).toBe(false);
      expect(await store.releaseMissionRecoveryLease('mission-lease', 'owner-b')).toBe(true);
    });
    it('exposes recovery lease claims through the Artifacts mission API', async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/artifacts/missions', missionRoutes);
      const base = '/api/artifacts/missions/mission-lease-api';

      await request(app).post('/api/artifacts/missions').send({
        missionId: 'mission-lease-api',
        tenantId: 'tenant-1',
        assistantId: 'assistant-1',
        status: 'running',
        currentStep: 0,
        totalSteps: 1,
        history: [],
        input: { missionId: 'mission-lease-api', prompt: 'Resume' },
        startedAt: new Date().toISOString(),
      }).expect(201);

      await request(app).post(`${base}/recovery-lease`).send({
        action: 'claim',
        ownerId: 'owner-a',
        leaseDurationMs: 30_000,
      }).expect(200, { claimed: true });
      await request(app).post(`${base}/recovery-lease`).send({
        action: 'claim',
        ownerId: 'owner-b',
        leaseDurationMs: 30_000,
      }).expect(200, { claimed: false });
      await request(app).post(`${base}/recovery-lease`).send({
        action: 'release',
        ownerId: 'owner-a',
      }).expect(200, { released: true });
    });
    it('blocks phase approval until tasks and expected artifacts are persisted', async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/artifacts/missions', missionRoutes);
      const base = '/api/artifacts/missions/mission-approval-gate';

      await request(app).put(`${base}/plan`).send({
        phases: [{
          id: 'phase-1',
          name: 'Review',
          requiresApproval: true,
          tasks: [{
            id: 'task-1',
            title: 'Prepare report',
            status: 'pending',
            expectedArtifacts: ['report'],
          }],
        }],
      }).expect(200);
      await request(app).put(`${base}/phases/phase-1`)
        .send({ status: 'awaiting_approval' })
        .expect(200);

      const blocked = await request(app)
        .post(`${base}/phases/phase-1/approve`)
        .send({ approvedBy: 'test' });
      expect(blocked.status).toBe(409);

      await request(app).put(`${base}/tasks/task-1`).send({
        status: 'completed',
        artifacts: [{ name: 'report', content: 'Published report contents' }],
      }).expect(200);
      const approved = await request(app)
        .post(`${base}/phases/phase-1/approve`)
        .send({ approvedBy: 'test' });
      expect(approved.status).toBe(200);
      expect(approved.body.status).toBe('approved');
      const artifacts = await request(app).get(`${base}/artifacts`).expect(200);
      expect(artifacts.body.artifacts).toEqual([
        expect.objectContaining({ name: 'report', status: 'approved', purpose: 'deliverable' }),
      ]);
    });
});
});
