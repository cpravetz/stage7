import { Request, Response } from "express";
import { MissionClient } from "../../client/MissionClient";
import { MissionPendingInteraction } from "../../types/workflow";
import { MissionOrchestrator } from "../../planner/MissionOrchestrator";
import { Stage7Error, logger } from "@stage7/shared";

/**
 * POST /missions/:workflowId/messages — records a conversation message, and
 * for a user message resolves any pending interaction or resumes the mission.
 */
export async function handleMissionMessage(
  req: Request,
  res: Response,
  client: MissionClient,
): Promise<void> {
  const workflowId = req.params.workflowId as string;
  const { content, role } = req.body as { content?: string; role?: string };
  const missionId = workflowId.startsWith("mission-")
    ? workflowId.slice(8)
    : workflowId;

  if (!content || typeof content !== "string") {
    throw Stage7Error.badRequest("content is required");
  }

  await recordMessage(client, { workflowId, missionId, content, role });

  if (role === "user") {
    await handleUserMessageReplies(res, client, {
      workflowId,
      missionId,
      content,
    });
    return;
  }
  res.status(202).json({ status: "accepted" });
}

async function recordMessage(
  client: MissionClient,
  message: {
    workflowId: string;
    missionId: string;
    content: string;
    role?: string;
  },
): Promise<void> {
  const event = {
    type: message.role === "user" ? "user" : "user_message",
    missionId: message.missionId,
    workflowId: message.workflowId,
    timestamp: Date.now(),
    data: { content: message.content, role: message.role || "user" },
  };
  // The broadcast persists the event as well, so the message is recorded once.
  await client.broadcastMissionUpdate(event, { requirePersistence: true });
}

async function handleUserMessageReplies(
  res: Response,
  client: MissionClient,
  ctx: { workflowId: string; missionId: string; content: string },
): Promise<void> {
  const { workflowId, missionId, content } = ctx;
  try {
    // A reply to a mission that is blocked on a question must resolve that
    // interaction. Check the persisted state before the in-process orchestrator
    // so a reply is never absorbed as conversation-only while a task waits.
    const result = await client.getMissionResult(workflowId);
    const pendingInteraction = (
      result?.output as
        | { outputs?: { pendingInteraction?: MissionPendingInteraction } }
        | undefined
    )?.outputs?.pendingInteraction;
    if (
      result?.status === "awaiting_review" &&
      pendingInteraction?.kind === "user_input"
    ) {
      // Every reply is the continuation response, whether it answers the
      // question, corrects the approach, or changes the goal. Classifying
      // first previously stranded feedback and "unclear" replies.
      await client.resumeMission(workflowId, {
        interactionResponse: content,
        continueWithMessage: true,
      });
      res.status(202).json({ status: "resuming" });
      return;
    }

    const active = MissionOrchestrator.getActive(missionId);
    if (active) {
      try {
        const handled = await active.orchestrator.handleUserMessage(
          active.ctx,
          content,
        );
        res.status(202).json({
          status: "accepted",
          acknowledgement: handled.acknowledgement,
          response: handled.response,
        });
        return;
      } catch (err) {
        logger.error(
          {
            missionId,
            error: err instanceof Error ? err.message : String(err),
          },
          "Failed to process active mission message",
        );
        res.status(500).json({
          error: "The mission received the message but could not process it.",
        });
        return;
      }
    }

    // Even when the persisted status is not yet awaiting_review, a user
    // message is still treated as a resume signal. resumeMission validates
    // state and throws if the mission cannot be resumed.
    await client.resumeMission(workflowId, { interactionResponse: content });
    res.status(202).json({ status: "resuming" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(
      { missionId, workflowId, error: message },
      "Failed to resume mission from user message",
    );
    res.status(409).json({ status: "not_resumed", error: message });
  }
}


