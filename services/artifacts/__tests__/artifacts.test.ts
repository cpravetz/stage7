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

describe('InMemoryStore', () => {
  let service: InMemoryStore;
  beforeEach(() => {
    service = new InMemoryStore();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  describe('documents', () => {
    it('should create and retrieve a document', async () => {
      const doc = await service.createDocument({
        id: 'doc-1',
        tenantId: 'tenant-1',
        collection: 'test',
        data: { name: 'Test' },
      });

      expect(doc.id).toBe('doc-1');
      expect(await service.getDocument('doc-1')).toBeDefined();
    });

    it('should update a document', async () => {
      await service.createDocument({
        id: 'doc-1',
        tenantId: 'tenant-1',
        collection: 'test',
        data: { name: 'Test' },
      });

      const updated = await service.updateDocument('doc-1', { data: { name: 'Updated' } });
      expect(updated?.data).toEqual({ name: 'Updated' });
    });

    it('should delete a document', async () => {
      await service.createDocument({
        id: 'doc-1',
        tenantId: 'tenant-1',
        collection: 'test',
        data: {},
      });

      expect(await service.deleteDocument('doc-1')).toBe(true);
      expect(await service.getDocument('doc-1')).toBeUndefined();
    });

    it('should query documents', async () => {
      await service.createDocument({
        id: 'doc-1',
        tenantId: 'tenant-1',
        collection: 'users',
        data: { name: 'Alice', age: 30 },
      });
      await service.createDocument({
        id: 'doc-2',
        tenantId: 'tenant-1',
        collection: 'users',
        data: { name: 'Bob', age: 25 },
      });

      const result = await service.queryDocuments({ collection: 'users', limit: 10 });
      expect(result.documents).toHaveLength(2);
      expect(result.total).toBe(2);
    });
  });
  describe('Brain persistence', () => {
    it('bounds Brain logs and upserts metrics by model and provider', async () => {
      const store = new InMemoryStore();
      for (let index = 0; index < 205; index++) {
        await store.appendBrainLog({ timestamp: new Date(index).toISOString(), index });
      }

      const entries = await store.listBrainLogs();
      expect(entries).toHaveLength(200);
      expect(entries[0].index).toBe(204);
      expect(entries[199].index).toBe(5);

      await store.saveBrainPerformanceMetric({ model: 'model-a', provider: 'provider-a', totalRequests: 1 });
      await store.saveBrainPerformanceMetric({ model: 'model-a', provider: 'provider-a', totalRequests: 2 });
      expect(await store.listBrainPerformanceMetrics()).toEqual([
        { model: 'model-a', provider: 'provider-a', totalRequests: 2 },
      ]);
      await store.clearBrainPerformanceMetrics();
      expect(await store.listBrainPerformanceMetrics()).toEqual([]);
    });
  });
});
