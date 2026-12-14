import type { Router } from 'express';
import { artifactsService as service } from '../../services/ArtifactsService';
import { asyncHandler, Stage7Error } from '@stage7/shared';
import { MissionState } from '../../types';
import { missionScope, requireMissionInScope } from './scope';
import { MissionStateSchema, RecoveryLeaseRequestSchema } from './schemas';

export function registerMissionCoreRoutes(router: Router): void {
  router.post('/', asyncHandler(async (req, res) => {
    const parsed = MissionStateSchema.parse(req.body);
    if (!parsed.tenantId) {
      throw Stage7Error.badRequest('tenantId is required');
    }
    // Ownership comes from the verified header, never from the body: a creator id
    // supplied by a client would let it claim another user's mission.
    const ownerHeader = req.headers['x-stage7-user-id'];
    const owner = typeof ownerHeader === 'string' && ownerHeader.trim() ? ownerHeader.trim() : undefined;
    await service.saveMissionState({
      ...(parsed as MissionState),
      ...(owner ? { createdBy: owner } : {}),
    } as MissionState);
    res.status(201).json(parsed);
  }));

  router.get('/', asyncHandler(async (req, res) => {
    const { tenantId, owner } = missionScope(req);
    const states = await service.listMissionStates(tenantId, owner);
    res.json({ missions: states });
  }));

  router.get('/approvals', asyncHandler(async (req, res) => {
    const { tenantId, owner } = missionScope(req);
    const approvals = await service.listPendingApprovals(tenantId, owner);
    res.json({ approvals });
  }));

  router.get('/:missionId', requireMissionInScope(), asyncHandler(async (req, res) => {
    const { tenantId, owner } = missionScope(req);
    const state = await service.getMissionState(req.params.missionId as string, tenantId, owner);
    if (!state) {
      throw Stage7Error.notFound('Mission not found');
    }
    res.json(state);
  }));

  router.post('/:missionId/recovery-lease', requireMissionInScope(), asyncHandler(async (req, res) => {
    const missionId = req.params.missionId as string;
    const request = RecoveryLeaseRequestSchema.parse(req.body);

    if (request.action === 'claim') {
      const now = new Date();
      const claimed = await service.claimMissionRecoveryLease(
        missionId,
        request.ownerId,
        new Date(now.getTime() + request.leaseDurationMs),
        now,
      );
      res.json({ claimed });
      return;
    }

    if (request.action === 'renew') {
      const renewed = await service.renewMissionRecoveryLease(
        missionId,
        request.ownerId,
        new Date(Date.now() + request.leaseDurationMs),
      );
      res.json({ renewed });
      return;
    }

    const released = await service.releaseMissionRecoveryLease(missionId, request.ownerId);
    res.json({ released });
  }));

  router.put('/:missionId', requireMissionInScope(), asyncHandler(async (req, res) => {
    const { tenantId, owner } = missionScope(req);
    const existing = await service.getMissionState(req.params.missionId as string, tenantId, owner);
    if (!existing) {
      throw Stage7Error.notFound('Mission not found');
    }
    const parsed = MissionStateSchema.partial().parse(req.body);
    const merged = { ...existing, ...parsed, updatedAt: new Date() } as MissionState;
    await service.saveMissionState(merged);
    res.json(merged);
  }));

  router.delete('/:missionId', requireMissionInScope(), asyncHandler(async (req, res) => {
    await service.deleteMissionState(req.params.missionId as string);
    res.status(204).send();
  }));
}
