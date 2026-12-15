import { Request, Response } from "express";
import { MissionClient } from "../../client/MissionClient";
import { WorkflowInput } from "../../types/workflow";
import {
  Stage7Error,
  logger,
  requestTenantId,
  requestUserId,
} from "@stage7/shared";
import { missionRecurrenceSchema } from "../../schedules/missionRecurrence";
import {
  createMissionSchedule,
  disableMissionSchedule,
  recordScheduleMission,
} from "../../schedules/missionScheduler";

/** POST /missions — starts a mission (optionally with a recurrence schedule). */
export async function handleStartMission(
  req: Request,
  res: Response,
  client: MissionClient,
): Promise<void> {
  logger.info("missions route handler called");
  const {
    missionId,
    prompt,
    tenantId,
    assistantId,
    createdBy,
    contextChunks,
    metadata,
    cronSchedule: requestedCronSchedule,
    recurrence,
  } = req.body;

  if (!missionId || !prompt) {
    throw Stage7Error.badRequest("missionId and prompt are required");
  }
  if (requestedCronSchedule !== undefined) {
    throw Stage7Error.badRequest(
      "Use recurrence settings instead of a cronSchedule string.",
    );
  }
  const parsedRecurrence = parseRecurrence(recurrence);

  const input: WorkflowInput = {
    missionId,
    // The tenant is a fact from the verified token, never the body: a client
    // cannot create a mission inside another tenant. A service caller with no
    // identity keeps the explicit body value (scheduler/event dispatchers).
    tenantId: requestTenantId(req) || tenantId || "tenant-1",
    assistantId: assistantId || "",
    createdBy:
      requestUserId(req) ||
      (typeof createdBy === "string" && createdBy.trim()
        ? createdBy.trim()
        : undefined),
    prompt,
    contextChunks,
    metadata,
  };

  const schedule = parsedRecurrence
    ? await createMissionSchedule(input, parsedRecurrence)
    : undefined;
  const workflowId = await startWithScheduleCleanup(
    client,
    input,
    schedule,
    missionId,
    req,
  );

  res.status(202).json({
    workflowId,
    status: "started",
    ...(schedule
      ? { scheduleId: schedule.scheduleId, nextRunAt: schedule.nextRunAt }
      : {}),
  });
}

function parseRecurrence(recurrence: unknown) {
  if (recurrence === undefined) return undefined;
  const result = missionRecurrenceSchema.safeParse(recurrence);
  if (!result.success) {
    throw Stage7Error.badRequest(
      "recurrence must specify a valid daily, weekly, or monthly schedule.",
    );
  }
  return result.data;
}

type MissionSchedule = Awaited<ReturnType<typeof createMissionSchedule>>;

async function startWithScheduleCleanup(
  client: MissionClient,
  input: WorkflowInput,
  schedule: MissionSchedule | undefined,
  missionId: string,
  req: Request,
): Promise<string> {
  try {
    const workflowId = await client.startMission(input);
    if (schedule)
      await recordScheduleMission(schedule.scheduleId, input.missionId);
    return workflowId;
  } catch (error) {
    if (schedule) {
      try {
        await disableMissionSchedule(schedule.scheduleId);
      } catch (cleanupError) {
        logger.error(
          {
            scheduleId: schedule.scheduleId,
            error:
              cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError),
          },
          "Failed to disable recurring schedule after mission start failure",
        );
      }
    }
    if (error instanceof Stage7Error) throw error;
    // OD-19 D3: the scheduler boundary answers a typed, safe 503; the real
    // cause stays in the log, joinable to the client response by requestId.
    logger.error(
      {
        missionId,
        requestId: req.id,
        err: error instanceof Error ? error.message : String(error),
      },
      "Mission start failed",
    );
    throw new Stage7Error(
      "Mission could not start: the workflow scheduler is unreachable.",
      503,
      { missionId },
    );
  }
}
