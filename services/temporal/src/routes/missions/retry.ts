import { Request, Response } from "express";
import { MissionClient } from "../../client/MissionClient";
import { WorkflowInput, MissionTaskCheckpoint } from "../../types/workflow";
import {
  Stage7Error,
  PlanSchema,
  logger,
  httpRequest,
  interServiceTimeoutMs,
} from "@stage7/shared";
import { getMissionResumeProgress } from "../../recovery/missionProgress";

/**
 * POST /missions/:workflowId/retry — restarts a failed/incomplete/canceled
 * mission from the last checkpointed phase/task, carrying prior guidance.
 */
export async function handleRetryMission(
  req: Request,
  res: Response,
  client: MissionClient,
  artifactsBase: URL | null,
): Promise<void> {
  const workflowId = req.params.workflowId as string;
  const { retryPrompt, userGuidance } = req.body as {
    retryPrompt?: string;
    userGuidance?: string;
  };

  const original = await client.getMissionResult(workflowId);
  if (!original) {
    throw Stage7Error.notFound("Mission not found");
  }
  if (
    original.status !== "failed" &&
    original.status !== "incomplete" &&
    original.status !== "canceled"
  ) {
    throw Stage7Error.badRequest(
      `Cannot retry mission with status: ${original.status}`,
    );
  }

  const originalPrompt = (original.input?.prompt || "")
    .replace(/\n*--- RETRY GUIDANCE ---[\s\S]*?--- END RETRY GUIDANCE ---/g, "")
    .trimEnd();
  const guidance = retryPrompt || userGuidance || "";

  // A retry must know completed work so it does not replay side effects.
  const missionId = original.missionId;
  const progress = await loadRetryProgress(missionId, artifactsBase);

  const completedPhases = progress.checkpoint.completedPhases || [];
  const completedTasks: MissionTaskCheckpoint[] =
    progress.checkpoint.completedTasks || [];
  const { resumeFromPhaseId, resumeFromTaskId } = progress;
  const retryCount = (original.input?.metadata?.retryCount as number) || 0;

  logger.info("missions route handler called");
  const input: WorkflowInput = {
    missionId, // Keep the same mission ID
    tenantId: original.input?.tenantId || "",
    assistantId: original.input?.assistantId || "",
    createdBy: original.input?.createdBy,
    prompt: originalPrompt,
    contextChunks: original.input?.contextChunks,
    retryGuidance: guidance,
    metadata: {
      ...original.input?.metadata,
      retryCount: retryCount + 1,
      retriedFrom: workflowId,
      retriedAt: Date.now(),
      retryGuidance: guidance,
    },
    completedPhases,
    completedTasks,
    resumeFromPhaseId,
    resumeFromTaskId,
  };

  const newWorkflowId = await client.startMission(input);

  res.status(202).json({
    workflowId: newWorkflowId,
    status: "started",
    missionId,
    retriedFrom: workflowId,
    retryCount: retryCount + 1,
    resumeFromPhaseId,
    resumeFromTaskId,
    completedPhasesCount: completedPhases.length,
    completedTasksCount: completedTasks.length,
  });
}

async function loadRetryProgress(missionId: string, artifactsBase: URL | null) {
  if (!artifactsBase) {
    throw new Stage7Error(
      "Cannot safely retry without the Artifacts persistence service.",
      503,
      { missionId },
    );
  }
  try {
    const planResponse = await httpRequest(
      `${artifactsBase.origin}/api/artifacts/missions/${encodeURIComponent(missionId)}/plan`,
      { timeoutMs: interServiceTimeoutMs() },
    );
    if (planResponse.status === 404) {
      // The mission failed before a plan was ever persisted, so there is no
      // completed work to protect and no side effect to replay. Retrying
      // from the start is safe; refusing the retry would leave the mission
      // permanently unrecoverable.
      logger.info(
        { missionId },
        "No persisted plan for mission; retrying from the start",
      );
      return {
        checkpoint: { version: 1, completedPhases: [], completedTasks: [] },
        resumeFromPhaseId: undefined as string | undefined,
        resumeFromTaskId: undefined as string | undefined,
      };
    }
    if (!planResponse.ok) {
      throw new Error(`Artifacts returned HTTP ${planResponse.status}`);
    }
    return getMissionResumeProgress(
      PlanSchema.parse(await planResponse.json()),
    );
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    logger.error(
      { missionId, error: details },
      "Cannot load persisted mission progress for retry",
    );
    throw new Stage7Error(
      "Cannot safely retry mission because its persisted plan and completed work could not be loaded.",
      503,
      { missionId },
    );
  }
}
