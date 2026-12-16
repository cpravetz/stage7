import type { Router } from 'express';
import { artifactsService as service } from '../../services/ArtifactsService';
import { asyncHandler, Stage7Error } from '@stage7/shared';
import { missionScope, requireMissionInScope } from './scope';
import { resolveMissionPlan } from './plan';
import {
  collectArtifactsFromEvents,
  collectArtifactsFromOutput,
  collectArtifactsFromPlan,
  createArtifactCollector,
  finalizeArtifactVersions,
} from './artifactCollector';
import { deleteMissionArtifact, findMissionArtifact } from './artifactLookup';

export function registerMissionArtifactsListRoutes(router: Router): void {
  router.get('/:missionId/artifacts', requireMissionInScope(), asyncHandler(async (req, res) => {
    const missionId = req.params.missionId as string;
    const { tenantId, owner } = missionScope(req);
    const plan = await resolveMissionPlan(missionId, tenantId, owner);

    const state = await service.getMissionState(missionId, tenantId, owner);
    const collector = createArtifactCollector(missionId);

    if (plan) {
      await collectArtifactsFromPlan(plan, missionId, collector);
    }

    collectArtifactsFromOutput(state, plan, collector);

    const missionEvents = await service.listMissionEvents(missionId, { type: 'task_completed' });
    collectArtifactsFromEvents(missionEvents, plan, collector);

    finalizeArtifactVersions(collector.artifacts);

    res.json({ artifacts: collector.artifacts });
  }));
}

export function registerMissionArtifactItemRoutes(router: Router): void {
  router.get('/:missionId/artifacts/:artifactId', requireMissionInScope(), asyncHandler(async (req, res) => {
    const { missionId, artifactId } = req.params;
    const { tenantId, owner } = missionScope(req);
    const state = await service.getMissionState(missionId, tenantId, owner);
    const found = await findMissionArtifact(missionId, artifactId, state);
    if (!found) throw Stage7Error.notFound('Artifact not found');
    res.json({ artifact: found });
  }));

  router.delete('/:missionId/artifacts/:artifactId', requireMissionInScope(), asyncHandler(async (req, res) => {
    const { missionId, artifactId } = req.params;
    const deleted = await deleteMissionArtifact(missionId, artifactId);
    if (!deleted) {
      throw Stage7Error.notFound('Artifact not found');
    }
    res.status(204).send();
  }));
}
