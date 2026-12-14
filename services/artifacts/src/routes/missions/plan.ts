import type { Router } from 'express';
import { artifactsService as service } from '../../services/ArtifactsService';
import { asyncHandler, Stage7Error } from '@stage7/shared';
import { missionScope, requireMissionInScope } from './scope';

export async function resolveMissionPlan(missionId: string, tenantId?: string, owner?: string): Promise<any> {
  let plan = await service.getMissionPlan(missionId);
  if (!plan) {
    const state = await service.getMissionState(missionId, tenantId, owner);
    if (state?.output && typeof state.output === 'object') {
      const outputAny = state.output as Record<string, unknown>;
      if (outputAny.plan) {
        plan = outputAny.plan;
      }
    }
  }
  return plan;
}

export function registerMissionPlanRoutes(router: Router): void {
  router.get('/:missionId/plan', requireMissionInScope(), asyncHandler(async (req, res) => {
    const missionId = req.params.missionId as string;
    const { tenantId, owner } = missionScope(req);
    const plan = await resolveMissionPlan(missionId, tenantId, owner);
    if (!plan) throw Stage7Error.notFound('Plan not found');
    res.json(plan);
  }));

  router.put('/:missionId/plan', requireMissionInScope(), asyncHandler(async (req, res) => {
    const plan = await service.saveMissionPlan(req.params.missionId as string, req.body);
    res.json(plan);
  }));

  router.get('/:missionId/phases/:phaseId', requireMissionInScope(), asyncHandler(async (req, res) => {
    const phase = await service.getMissionPhase(req.params.missionId as string, req.params.phaseId as string);
    if (!phase) throw Stage7Error.notFound('Phase not found');
    res.json(phase);
  }));

  router.put('/:missionId/phases/:phaseId', requireMissionInScope(), asyncHandler(async (req, res) => {
    const phase = await service.updateMissionPhase(req.params.missionId as string, req.params.phaseId as string, req.body);
    res.json(phase);
  }));

  router.get('/:missionId/tasks/:taskId', requireMissionInScope(), asyncHandler(async (req, res) => {
    const task = await service.getMissionTask(req.params.missionId as string, req.params.taskId as string);
    if (!task) throw Stage7Error.notFound('Task not found');
    res.json(task);
  }));

  router.put('/:missionId/tasks/:taskId', requireMissionInScope(), asyncHandler(async (req, res) => {
    const task = await service.updateMissionTask(req.params.missionId as string, req.params.taskId as string, req.body);
    res.json(task);
  }));
}
