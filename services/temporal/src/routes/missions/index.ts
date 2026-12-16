console.log("missions route module loaded");
import { Router, Request, Response } from "express";
import { MissionClient } from "../../client/MissionClient";
import {
  asyncHandler,
  requireTenantContext,
  Stage7Error,
} from "@stage7/shared";
import {
  listMissionSchedules,
  stopMissionSchedule,
} from "../../schedules/missionScheduler";
import {
  validateServiceUrl,
  assertMissionInScope,
  filterMissionsForScope,
} from "./scope";
import { handleStartMission } from "./start";
import { handleRetryMission } from "./retry";
import { handleResumeMission } from "./resume";
import { handleMissionMessage } from "./messages";

export { validateServiceUrl } from "./scope";
export const missionClient = new MissionClient();
const client = missionClient;
const artifactsBase = validateServiceUrl(process.env.ARTIFACTS_URL);

function assertInScope(req: Request, workflowId: string): Promise<void> {
  return assertMissionInScope(req, workflowId, artifactsBase);
}

const router: Router = Router();
router.use(requireTenantContext());

router.post(
  "/missions",
  asyncHandler(async (req: Request, res: Response) => {
    await handleStartMission(req, res, client);
  }),
);

router.post(
  "/missions/:workflowId/retry",
  asyncHandler(async (req: Request, res: Response) => {
    await handleRetryMission(req, res, client, artifactsBase);
  }),
);

router.post(
  "/watches/:watchId/run",
  asyncHandler(async (req: Request, res: Response) => {
    const watchId = req.params.watchId as string;
    if (!watchId) throw Stage7Error.badRequest("watchId required");
    const workflowId = await client.startWatch(watchId);
    res.status(202).json({ workflowId, status: "started" });
  }),
);

router.get(
  "/missions",
  asyncHandler(async (req: Request, res: Response) => {
    const result = await client.listMissions();
    // List responses are filtered in-process to the caller's scope. The
    // artifacts service serves the unscoped service listing, so a user's view
    // must narrow it to their own tenant/user missions.
    const visible = filterMissionsForScope(req, result);
    res.json({ missions: visible });
  }),
);

router.get(
  "/missions/recurring",
  asyncHandler(async (_req: Request, res: Response) => {
    const schedules = await listMissionSchedules();
    res.json({ schedules });
  }),
);

router.post(
  "/missions/recurring/:scheduleId/stop",
  asyncHandler(async (req: Request, res: Response) => {
    const stopped = await stopMissionSchedule(req.params.scheduleId as string);
    if (!stopped)
      throw Stage7Error.notFound("Recurring mission schedule not found");
    res.json({ status: "stopped" });
  }),
);

router.get(
  "/missions/:workflowId",
  asyncHandler(async (req: Request, res: Response) => {
    const workflowId = req.params.workflowId as string;
    await assertInScope(req, workflowId);
    const result = await client.getMissionResult(workflowId);
    if (!result) {
      throw Stage7Error.notFound("Workflow not found");
    }
    res.json(result);
  }),
);

router.post(
  "/missions/:workflowId/terminate",
  asyncHandler(async (req: Request, res: Response) => {
    const workflowId = req.params.workflowId as string;
    await assertInScope(req, workflowId);
    const status = await client.terminateMission(workflowId);
    if (status === "stopping") {
      res.status(202).json({ status });
      return;
    }
    res.status(204).send();
  }),
);

router.post(
  "/missions/:workflowId/start",
  asyncHandler(async (req: Request, res: Response) => {
    await handleResumeMission(req, res, client, artifactsBase);
  }),
);

router.post(
  "/missions/:workflowId/pause",
  asyncHandler(async (req: Request, res: Response) => {
    const workflowId = req.params.workflowId as string;
    await assertInScope(req, workflowId);
    const status = await client.pauseMission(workflowId);
    res.status(status === "paused" ? 200 : 202).json({ status });
  }),
);

router.post(
  "/missions/:workflowId/stop",
  asyncHandler(async (req: Request, res: Response) => {
    const workflowId = req.params.workflowId as string;
    await assertInScope(req, workflowId);
    const status = await client.terminateMission(workflowId);
    res.status(status === "stopping" ? 202 : 200).json({ status });
  }),
);

router.delete(
  "/missions/:workflowId",
  asyncHandler(async (req: Request, res: Response) => {
    const workflowId = req.params.workflowId as string;
    await assertInScope(req, workflowId);
    const outcome = await client.deleteMission(workflowId);
    if (outcome === "stopping") {
      // The mission is still winding down. The runner removes its persisted
      // artifacts, including the live feed events, once it has finalized.
      res.status(202).json({ status: "stopping" });
      return;
    }
    res.status(204).send();
  }),
);

router.post(
  "/missions/:workflowId/messages",
  asyncHandler(async (req: Request, res: Response) => {
    await handleMissionMessage(req, res, client);
  }),
);

export default router;
