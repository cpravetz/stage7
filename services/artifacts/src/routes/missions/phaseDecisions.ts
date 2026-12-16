import type { Router } from 'express';
import { artifactsService as service } from '../../services/ArtifactsService';
import { asyncHandler, Stage7Error } from '@stage7/shared';
import { requireMissionInScope } from './scope';

async function collectApprovalBlockers(
  missionId: string,
  phaseId: string,
  planPhase: Record<string, any>,
): Promise<{ incompleteTasks: string[]; missingArtifactTasks: string[] }> {
  const tasks = Array.isArray(planPhase.tasks) ? planPhase.tasks : [];
  if (tasks.length === 0) {
    throw new Stage7Error('Cannot approve a phase without completed tasks', 409, { phaseId });
  }
  const incompleteTasks: string[] = [];
  const missingArtifactTasks: string[] = [];
  for (const task of tasks) {
    const taskId = typeof task.id === 'string' ? task.id : '';
    if (!taskId) throw Stage7Error.badRequest('Phase contains a task without an id', { phaseId });
    const persistedTask = await service.getMissionTask(missionId, taskId);
    if ((persistedTask?.status || task.status) !== 'completed') {
      incompleteTasks.push(taskId);
    }
    const expectedArtifacts = Array.isArray(task.expectedArtifacts) ? task.expectedArtifacts : [];
    const persistedArtifacts = Array.isArray(persistedTask?.artifacts) && persistedTask.artifacts.length > 0
      ? persistedTask.artifacts
      : Array.isArray(task.artifacts) ? task.artifacts : [];
    if (expectedArtifacts.length > 0 && persistedArtifacts.length === 0) {
      missingArtifactTasks.push(taskId);
    }
  }
  return { incompleteTasks, missingArtifactTasks };
}

function registerPhaseApproveRoute(router: Router): void {
  router.post('/:missionId/phases/:phaseId/approve', requireMissionInScope(), asyncHandler(async (req, res) => {
    const missionId = req.params.missionId as string;
    const phaseId = req.params.phaseId as string;
    const { approvedBy } = req.body as { approvedBy?: string };
    const plan = await service.getMissionPlan(missionId);
    const planPhase = (plan as { phases?: Array<Record<string, any>> } | undefined)?.phases
      ?.find((candidate) => candidate.id === phaseId);
    if (!planPhase) throw Stage7Error.notFound('Phase plan not found');
    const persistedPhase = await service.getMissionPhase(missionId, phaseId);
    if ((persistedPhase?.status || planPhase.status) !== 'awaiting_approval') {
      throw new Stage7Error('Phase is not awaiting approval', 409, { phaseId });
    }
    const { incompleteTasks, missingArtifactTasks } = await collectApprovalBlockers(missionId, phaseId, planPhase);
    if (incompleteTasks.length > 0 || missingArtifactTasks.length > 0) {
      throw new Stage7Error(
        'Cannot approve phase until all tasks are complete and expected deliverables are published',
        409,
        { phaseId, incompleteTasks, missingArtifactTasks },
      );
    }
    const phase = await service.updateMissionPhase(missionId, phaseId, {
      status: 'approved',
      approvedAt: Date.now(),
      approvedBy: approvedBy || 'user',
    });
    await service.appendMissionEvent(missionId, {
      type: 'phase_approved',
      timestamp: Date.now(),
      data: { phaseId, approvedBy: approvedBy || 'user' },
    });
    res.json(phase);
  }));
}

function registerPhaseRejectRoute(router: Router): void {
  router.post('/:missionId/phases/:phaseId/reject', requireMissionInScope(), asyncHandler(async (req, res) => {
    const { reason, rejectedBy } = req.body as { reason?: string; rejectedBy?: string };
    const phase = await service.updateMissionPhase(req.params.missionId as string, req.params.phaseId as string, {
      status: 'rejected',
      rejectionReason: reason,
    });
    await service.appendMissionEvent(req.params.missionId as string, {
      type: 'phase_rejected',
      timestamp: Date.now(),
      data: { phaseId: req.params.phaseId, reason, rejectedBy: rejectedBy || 'user' },
    });
    res.json(phase);
  }));
}

export function registerMissionPhaseDecisionRoutes(router: Router): void {
  registerPhaseApproveRoute(router);
  registerPhaseRejectRoute(router);
}
