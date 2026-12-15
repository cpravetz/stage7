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

describe('InMemoryStore (part 2) (part 2)', () => {
  let service: InMemoryStore;
  beforeEach(() => {
    service = new InMemoryStore();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
describe('missions', () => {
    beforeEach(() => mockArtifactsService(new InMemoryStore()));
    it('preserves completed task results when an amendment is saved and shows added tasks for approval', async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/artifacts/missions', missionRoutes);
      const base = '/api/artifacts/missions/mission-amended-approval';
      const originalTask = {
        id: 'task-1',
        title: 'Prepare report',
        status: 'pending',
        expectedArtifacts: ['report'],
      };

      await request(app).put(`${base}/plan`).send({
        phases: [{ id: 'phase-1', name: 'Review', requiresApproval: true, tasks: [originalTask] }],
      }).expect(200);
      await request(app).put(`${base}/tasks/task-1`).send({
        phaseId: 'phase-1',
        status: 'completed',
        output: 'Report complete',
        artifacts: [{ name: 'report', content: 'Published report contents' }],
      }).expect(200);

      const amendment = {
        id: 'phase-1-amendment-1',
        title: 'Verify report',
        status: 'pending',
        expectedArtifacts: ['verification'],
      };
      await request(app).put(`${base}/plan`).send({
        phases: [{
          id: 'phase-1',
          name: 'Review',
          requiresApproval: true,
          tasks: [originalTask, amendment],
        }],
      }).expect(200);
      await request(app).put(`${base}/phases/phase-1`)
        .send({ status: 'awaiting_approval', approvalQuestion: 'Approve the deliverables?' })
        .expect(200);

      const planResponse = await request(app).get(`${base}/plan`).expect(200);
      expect(planResponse.body.phases[0].tasks).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: 'task-1',
          status: 'completed',
          output: 'Report complete',
          artifacts: [{ name: 'report', content: 'Published report contents' }],
        }),
        expect.objectContaining({ id: amendment.id, status: 'pending' }),
      ]));

      const approvals = await request(app).get('/api/artifacts/missions/approvals').expect(200);
      expect(approvals.body.approvals[0].tasks).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'task-1', status: 'completed' }),
        expect.objectContaining({ id: amendment.id, status: 'pending' }),
      ]));

      const blocked = await request(app)
        .post(`${base}/phases/phase-1/approve`)
        .send({ approvedBy: 'test' });
      expect(blocked.status).toBe(409);
      expect(blocked.body.details.incompleteTasks).toContain(amendment.id);

      await request(app).put(`${base}/tasks/${amendment.id}`).send({
        phaseId: 'phase-1',
        status: 'completed',
        artifacts: [{ name: 'verification', content: 'Verified report' }],
      }).expect(200);
      await request(app)
        .post(`${base}/phases/phase-1/approve`)
        .send({ approvedBy: 'test' })
        .expect(200);
    });
    it('waits for mission-state persistence to finish before resolving', async () => {
      let finishWrite!: () => void;
      const write = new Promise<void>((resolve) => { finishWrite = resolve; });
      jest.spyOn(InMemoryStore.prototype, 'saveMissionState').mockReturnValue(write);
      const state = {
        missionId: 'mission-write-order',
        tenantId: 'tenant-1',
        assistantId: 'assistant-1',
        status: 'running' as const,
        currentStep: 0,
        totalSteps: 1,
        history: [],
        input: { prompt: 'test' },
        startedAt: new Date(),
      };
      let resolved = false;

      const pending = service.saveMissionState(state).then(() => { resolved = true; });
      await Promise.resolve();
      expect(resolved).toBe(false);
      finishWrite();
      await pending;
      expect(resolved).toBe(true);
    });
    it('should save and retrieve mission state', async () => {
      const state = {
        missionId: 'mission-1',
        tenantId: 'tenant-1',
        assistantId: 'asst-1',
        status: 'running' as const,
        currentStep: 0,
        totalSteps: 3,
        history: [],
        input: { prompt: 'test' },
        startedAt: new Date(),
      };

      await service.saveMissionState(state);
      const retrieved = await service.getMissionState('mission-1');
      expect(retrieved).toBeDefined();
      expect(retrieved?.status).toBe('running');
    });
    it('should delete a mission state', async () => {
      await service.saveMissionState({
        missionId: 'mission-del',
        tenantId: 'tenant-1',
        assistantId: 'asst-1',
        status: 'running' as const,
        currentStep: 0,
        totalSteps: 3,
        history: [],
        input: { prompt: 'test' },
        startedAt: new Date(),
      });

      await service.saveMissionPlan('mission-del', { phases: [] });
      await service.updateMissionPhase('mission-del', 'phase-1', { name: 'Phase 1' });
      await service.updateMissionTask('mission-del', 'task-1', { name: 'Task 1' });
      await service.appendMissionEvent('mission-del', { type: 'test' });

      await service.deleteMissionState('mission-del');
       expect(await service.getMissionState('mission-del')).toBeUndefined();
       expect(await service.getMissionPlan('mission-del')).toBeUndefined();
       expect(await service.getMissionPhase('mission-del', 'phase-1')).toBeUndefined();
       expect(await service.getMissionTask('mission-del', 'task-1')).toBeUndefined();
       expect(await service.listMissionEvents('mission-del')).toEqual([]);
     });
    it('should list pending approvals with assistantId', async () => {
      await service.saveMissionState({
        missionId: 'mission-appr-1',
        tenantId: 'tenant-1',
        assistantId: 'asst-pm',
        status: 'running' as const,
        currentStep: 0,
        totalSteps: 3,
        history: [],
        input: { prompt: 'test' },
        startedAt: new Date(),
      });

      await service.updateMissionPhase('mission-appr-1', 'phase-1', {
        name: 'Planning',
        status: 'awaiting_approval',
        approvalQuestion: 'Approve planning phase?',
      });

      const approvals = await service.listPendingApprovals();
      expect(approvals).toHaveLength(1);
      expect(approvals[0].missionId).toBe('mission-appr-1');
      expect(approvals[0].phaseId).toBe('phase-1');
      expect(approvals[0].assistantId).toBe('asst-pm');
      expect(approvals[0].question).toBe('Approve planning phase?');
    });
    it('should list pending approvals with undefined assistantId when mission has no assistantId', async () => {
      await service.saveMissionState({
        missionId: 'mission-appr-2',
        tenantId: 'tenant-1',
        assistantId: '',
        status: 'running' as const,
        currentStep: 0,
        totalSteps: 3,
        history: [],
        input: { prompt: 'test' },
        startedAt: new Date(),
      });

      await service.updateMissionPhase('mission-appr-2', 'phase-1', {
        name: 'Planning',
        status: 'awaiting_approval',
        approvalQuestion: 'Approve?',
      });

      const approvals = await service.listPendingApprovals();
      expect(approvals).toHaveLength(1);
      expect(approvals[0].assistantId).toBe('');
    });
});
});
