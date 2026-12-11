/**
 * Pending-approval API (ADK_DEVELOPER_GUIDE.md §7.3).
 *
 * Until this existed the only way to answer a gate was to re-submit the *entire*
 * original input with `confirmation: true`. That is not an approval mechanism:
 * the caller had to reconstruct a payload it may no longer have, and re-submitting
 * a stale copy of a whole collection is exactly the lost-update this release also
 * fixes in the store (§4.3). Approval resumes the run the user was shown, from the
 * input the runtime recorded, and nothing else.
 */

import { Router } from "express";
import { z } from "zod";
import { asyncHandler, requireTenantContext } from "@stage7/shared";
import { toolRegistry, executor } from "../utils/sharedInstance";
import logger from "../utils/logger";
import {
  approvalBlocker,
  approvalDigest,
  staleFields,
  type PendingApproval,
} from "../adk/approvals";
import { recordRunTrace } from "../services/RunTrace";
import type { Tool } from "../types";

const router: Router = Router();
router.use(requireTenantContext());

const decisionSchema = z.object({
  /** Who decided. Free text; the audit record is only as good as this. */
  actor: z.string().max(200).optional(),
  /** Overrides the merged config the run will use; refused if it changes the hash. */
  config: z.record(z.string(), z.unknown()).optional(),
  note: z.string().max(2000).optional(),
});

function publicView(approval: PendingApproval): Record<string, unknown> {
  return {
    executionId: approval.executionId,
    toolId: approval.toolId,
    toolName: approval.toolName,
    assistantId: approval.assistantId,
    workspaceId: approval.workspaceId,
    triggerKind: approval.triggerKind,
    triggerKey: approval.triggerKey,
    input: approval.input,
    status: approval.status,
    createdAt: approval.createdAt,
    expiresAt: approval.expiresAt,
    resolvedAt: approval.resolvedAt,
    resolvedBy: approval.resolvedBy,
    reason: approval.reason,
  };
}

/**
 * The queue.
 *
 * `status=pending` is the default because that is the only list an operator has a
 * reason to act on; the resolved ones are fetched by id, or with `status=all` when
 * someone is auditing what happened rather than what is waiting.
 */
router.get(
  "/approvals",
  asyncHandler(async (req, res) => {
    const status =
      typeof req.query.status === "string" ? req.query.status : "pending";
    const assistantId =
      typeof req.query.assistantId === "string"
        ? req.query.assistantId.trim()
        : "";
    let records: PendingApproval[] = await executor.pendingApprovals.list();
    if (status !== "all")
      records = records.filter(
        (record: PendingApproval) => record.status === status,
      );
    if (assistantId)
      records = records.filter(
        (record: PendingApproval) => record.assistantId === assistantId,
      );
    res.json({ approvals: records.map(publicView), count: records.length });
  }),
);

router.get(
  "/approvals/:executionId",
  asyncHandler(async (req, res) => {
    const approval = await executor.pendingApprovals.get(
      req.params.executionId as string,
    );
    if (!approval) {
      res
        .status(404)
        .json({
          success: false,
          error: "No pending approval with that execution id",
        });
      return;
    }
    res.json({ approval: publicView(approval) });
  }),
);

/**
 * Approve and run.
 *
 * The stored input is authoritative. `config` may narrow it, but only to the same
 * configuration the card showed: a config that changes the digest means the user
 * is approving something they were never shown, so it is refused as stale instead
 * of executed. That is the whole point of recording the hash.
 */
router.post(
  "/approvals/:executionId/approve",
  asyncHandler(async (req, res) => {
    const body = decisionSchema.parse(req.body ?? {});
    const executionId = req.params.executionId as string;
    const approval = await executor.pendingApprovals.get(executionId);
    if (!approval) {
      res
        .status(404)
        .json({
          success: false,
          error: "No pending approval with that execution id",
        });
      return;
    }

    const blocked = approvalBlocker(approval);
    if (blocked) {
      res
        .status(409)
        .json({
          success: false,
          error: blocked,
          approval: publicView(approval),
        });
      return;
    }

    const config = body.config ?? approval.config;
    const changed = staleFields(approval, config);
    if (changed.length > 0) {
      const reason =
        `Refused: the ${changed.join(" and ")} changed after this approval card was shown. ` +
        "The run would not be the action that was approved. Re-run the Skill to get a fresh card.";
      const stale = await executor.pendingApprovals.resolve(
        executionId,
        "stale",
        { reason },
      );
      // Traced like the expiry sweep's approval.expired (OD-35 D8): a
      // transition that ends a run without executing it must still leave the
      // run's trace saying why.
      recordRunTrace({
        executionId,
        phase: "approval",
        event: "approval.stale",
        reason: "config-changed-after-card",
        detail: { toolId: approval.toolId, changed, message: reason },
      });
      res
        .status(409)
        .json({
          success: false,
          error: reason,
          approval: stale ? publicView(stale) : publicView(approval),
        });
      return;
    }

    const tool = toolRegistry.get(approval.toolId);
    if (!tool) {
      res.status(410).json({
        success: false,
        error: `Skill "${approval.toolId}" is no longer registered, so this approval cannot be executed.`,
      });
      return;
    }

    const resolved = await executor.pendingApprovals.resolve(
      executionId,
      "approved",
      {
        ...(body.actor ? { resolvedBy: body.actor } : {}),
        ...(body.note ? { reason: body.note } : {}),
      },
    );
    if (!resolved || resolved.status !== "approved") {
      res.status(409).json({
        success: false,
        error:
          "This approval was resolved by another request before this one completed.",
        approval: resolved ? publicView(resolved) : undefined,
      });
      return;
    }

    // Re-run with the stored input plus the approval flag. The execution id is
    // reused, so the executor's own idempotency record makes a double-click
    // return the existing execution instead of sending twice.
    const execution = await executor.executeOrRequestCredentials(
      tool as Tool,
      { ...approval.input, confirmation: true },
      undefined,
      {
        ...(approval.workspaceId ? { workspaceId: approval.workspaceId } : {}),
        assistantId: approval.assistantId,
        executionId,
        idempotencyKey: executionId,
        requestId: executionId,
        context: {
          triggeredBy: approval.triggerKind,
          ...(approval.triggerKey ? { triggerKey: approval.triggerKey } : {}),
          approvedBy: body.actor ?? "user",
          approvalExecutionId: executionId,
        },
      },
    );

    logger.info(
      {
        executionId,
        toolId: approval.toolId,
        triggerKind: approval.triggerKind,
        actor: body.actor,
      },
      "Pending approval approved and resumed",
    );
    res.json({ success: true, approval: publicView(resolved), execution });
  }),
);

router.post(
  "/approvals/:executionId/reject",
  asyncHandler(async (req, res) => {
    const body = decisionSchema.parse(req.body ?? {});
    const executionId = req.params.executionId as string;
    const approval = await executor.pendingApprovals.get(executionId);
    if (!approval) {
      res
        .status(404)
        .json({
          success: false,
          error: "No pending approval with that execution id",
        });
      return;
    }
    const resolved = await executor.pendingApprovals.resolve(
      executionId,
      "rejected",
      {
        ...(body.actor ? { resolvedBy: body.actor } : {}),
        ...(body.note ? { reason: body.note } : {}),
      },
    );
    if (!resolved || resolved.status !== "rejected") {
      res.status(409).json({
        success: false,
        error: "This approval was already resolved.",
        approval: resolved ? publicView(resolved) : undefined,
      });
      return;
    }
    logger.info(
      { executionId, toolId: approval.toolId, actor: body.actor },
      "Pending approval rejected",
    );
    res.json({ success: true, approval: publicView(resolved) });
  }),
);

/**
 * Fingerprint of the configuration a pending run would use now.
 *
 * Exposed so a client can show "this changed" before the user clicks approve,
 * rather than learning it from a 409. It is the same digest the approval check
 * computes, so the two cannot disagree.
 */
router.get(
  "/approvals/:executionId/drift",
  asyncHandler(async (req, res) => {
    const approval = await executor.pendingApprovals.get(
      req.params.executionId as string,
    );
    if (!approval) {
      res
        .status(404)
        .json({
          success: false,
          error: "No pending approval with that execution id",
        });
      return;
    }
    res.json({
      executionId: approval.executionId,
      inputHash: approval.inputHash,
      currentInputHash: approvalDigest(approval.input),
      configHash: approval.configHash,
      changed: staleFields(approval, approval.config),
    });
  }),
);

export default router;
