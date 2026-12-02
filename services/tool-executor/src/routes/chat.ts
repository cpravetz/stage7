/**
 * Assistant Chat Window notifications (§4.2, `ctx.chat.notify`).
 *
 * A Skill runs in a spawned process with no channel back to the UI, so a
 * proactive status update has to be written somewhere the UI can read it. It goes
 * to the same Mongo-backed artifacts service the rest of instance state lives in,
 * under a collection the chat surface already knows how to page through.
 *
 * `ctx.chat.ask` deliberately does not exist as a route: a question needs an
 * answer before the run can continue, and a sandboxed execution has no turn to
 * receive one on. The runtime refuses it with a user-safe explanation rather than
 * hanging (see `stage7-runtime.js`).
 */

import { Router } from "express";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  asyncHandler,
  httpRequest,
  requireTenantContext,
} from "@stage7/shared";
import logger from "../utils/logger";

const router: Router = Router();
router.use(requireTenantContext());

const ARTIFACTS_URL = process.env.ARTIFACTS_URL || "";
const NOTIFICATIONS_COLLECTION = "assistant-chat-notifications";
const REMOTE_TIMEOUT_MS = Number(process.env.CHAT_NOTIFY_TIMEOUT_MS) || 3000;

const notificationSchema = z.object({
  message: z.string().min(1).max(4000),
  assistantId: z.string().max(200).optional(),
  executionId: z.string().max(200).optional(),
  tenantId: z.string().max(200).optional(),
  /** The dispatch chain, so a looping Skill's notifications are traceable (§8.5). */
  origin: z.string().max(200).optional(),
});

router.post(
  "/chat/notifications",
  asyncHandler(async (req, res) => {
    const body = notificationSchema.parse(req.body ?? {});
    const record = {
      id: `chat-${randomUUID()}`,
      assistantId: body.assistantId ?? "",
      executionId: body.executionId ?? "",
      message: body.message,
      ...(body.origin ? { origin: body.origin } : {}),
      createdAt: new Date().toISOString(),
    };

    if (ARTIFACTS_URL) {
      try {
        const response = await httpRequest(
          `${ARTIFACTS_URL}/api/artifacts/documents`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              id: record.id,
              tenantId: body.tenantId || "system",
              collection: NOTIFICATIONS_COLLECTION,
              data: { collection: NOTIFICATIONS_COLLECTION, data: record },
            }),
            timeoutMs: REMOTE_TIMEOUT_MS,
          },
        );
        if (!response.ok) {
          logger.warn(
            { status: response.status, assistantId: record.assistantId },
            "Chat notification could not be persisted; the run continues",
          );
        }
      } catch (err) {
        // A notification is advisory. The Skill that sent it has already done its
        // work, and failing this request would fail the run for a lost courtesy.
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          "Chat notification persistence failed; the run continues",
        );
      }
    }

    res.status(202).json({ success: true, notification: record });
  }),
);

router.get(
  "/chat/notifications",
  asyncHandler(async (req, res) => {
    const assistantId =
      typeof req.query.assistantId === "string" ? req.query.assistantId : "";
    if (!ARTIFACTS_URL) {
      res.json({ notifications: [] });
      return;
    }
    try {
      const response = await httpRequest(
        `${ARTIFACTS_URL}/api/artifacts/documents/search`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            collection: NOTIFICATIONS_COLLECTION,
            limit: 100,
          }),
          timeoutMs: REMOTE_TIMEOUT_MS,
        },
      );
      const body = response.ok
        ? ((await response.json()) as { documents?: unknown[] })
        : { documents: [] };
      const notifications = (body.documents ?? [])
        .map((doc: any) => doc?.data?.data ?? doc?.data ?? doc)
        .filter((entry: any) => entry && typeof entry.message === "string")
        .filter(
          (entry: any) => !assistantId || entry.assistantId === assistantId,
        );
      res.json({ notifications });
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "Chat notification read failed",
      );
      res.json({ notifications: [] });
    }
  }),
);

export default router;
