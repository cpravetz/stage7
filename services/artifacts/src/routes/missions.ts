import { Router } from 'express';
import { persistenceGuard, tenantGuard } from './missions/scope';
import { registerMissionCoreRoutes } from './missions/core';
import { registerMissionPlanRoutes } from './missions/plan';
import { registerMissionEventReadRoutes, registerMissionEventWriteRoutes } from './missions/eventRoutes';
import { registerMissionArtifactsListRoutes, registerMissionArtifactItemRoutes } from './missions/artifacts';
import { registerMissionArtifactUploadRoutes } from './missions/artifactUpload';
import { registerMissionPhaseDecisionRoutes } from './missions/phaseDecisions';

const router: Router = Router();
router.use(persistenceGuard);
router.use(tenantGuard);

registerMissionCoreRoutes(router);
registerMissionPlanRoutes(router);
registerMissionEventReadRoutes(router);
registerMissionArtifactsListRoutes(router);
registerMissionArtifactItemRoutes(router);
registerMissionArtifactUploadRoutes(router);
registerMissionEventWriteRoutes(router);
registerMissionPhaseDecisionRoutes(router);

export default router;
