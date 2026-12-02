/**
 * Pending approvals (ADK_DEVELOPER_GUIDE.md §7.3).
 *
 * The gate itself is old: a gated Skill stops with `ConfirmationRequiredError`
 * and the workspace records a `draft` approval. What was missing is what happens
 * *after* that, and the four questions §7.3 now answers:
 *
 *   - **Queueing.** A gated run is a record, not a workspace-history side effect,
 *     so it can be listed, approved, rejected, and counted. A run with no
 *     workspace (an event-triggered one) still gets a record — that is the case
 *     that had nowhere to land before.
 *   - **Expiry.** Each record carries `expiresAt`. A schedule gets a day, an event
 *     an hour: a cron re-fires on its own, so an unanswered card is a missed
 *     window rather than a lost action, while an event is a single occurrence and
 *     approving it a week later acts on a world that has moved on.
 *   - **Idempotency.** The key is `executionId`, the same key the executor already
 *     uses for execution records. A trigger that re-fires the same occurrence
 *     updates the one pending record instead of stacking a second card.
 *   - **Stale input.** `inputHash` and `configHash` are taken when the card is
 *     created. Approval recomputes them; a mismatch flips the record to `stale`
 *     and refuses, because the user approved a specific action against a specific
 *     configuration, not "whatever this Skill is configured to do now".
 */

import { createHash } from "node:crypto";

export type PendingApprovalStatus =
  "pending" | "approved" | "rejected" | "expired" | "stale";

export type ApprovalTriggerKind = "user" | "schedule" | "event";

export interface PendingApproval {
  /** Also the idempotency key: one pending record per execution. */
  executionId: string;
  toolId: string;
  toolName: string;
  assistantId: string;
  workspaceId?: string;
  triggerKind: ApprovalTriggerKind;
  /** The trigger that produced the run, for a schedule or an event. */
  triggerKey?: string;
  /** Exactly the input the handler would have run with. */
  input: Record<string, unknown>;
  /** The merged configuration the run resolved, for the stale-input check. */
  config: Record<string, unknown>;
  /** `sha256` of the resolved input, recomputed on approval. */
  inputHash: string;
  /** `sha256` of the merged config, recomputed on approval. */
  configHash: string;
  status: PendingApprovalStatus;
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  /** Why the record is `stale` or `expired`, in user-safe wording. */
  reason?: string;
}

/**
 * Default lifetime per trigger kind.
 *
 * A day for a schedule and an hour for an event is a policy, not a fact: both are
 * overridable per Skill with `manifest.approvalTtlMs` (or the run's
 * `context.approvalTtlMs`), and the record always states the expiry it got.
 */
export const DEFAULT_APPROVAL_TTL_MS: Record<ApprovalTriggerKind, number> = {
  user: 24 * 60 * 60 * 1000,
  schedule: 24 * 60 * 60 * 1000,
  event: 60 * 60 * 1000,
};

/**
 * A stable digest of a JSON value.
 *
 * Key order is normalized so the same input hashes the same whether it was built
 * by a form, a schedule's `defaultInput`, or an event's `mapEventToInput`. A
 * hash that changed with key order would report every approval as stale.
 */
export function approvalDigest(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

export interface CreatePendingApprovalOptions {
  executionId: string;
  toolId: string;
  toolName: string;
  assistantId: string;
  workspaceId?: string;
  triggerKind: ApprovalTriggerKind;
  triggerKey?: string;
  input: Record<string, unknown>;
  config?: Record<string, unknown>;
  /** Overrides the per-kind default. */
  ttlMs?: number;
  now?: Date;
}

export function createPendingApproval(
  options: CreatePendingApprovalOptions,
): PendingApproval {
  const now = options.now ?? new Date();
  const ttl =
    Number.isFinite(options.ttlMs) && (options.ttlMs as number) > 0
      ? (options.ttlMs as number)
      : DEFAULT_APPROVAL_TTL_MS[options.triggerKind];
  const config = options.config ?? {};

  return {
    executionId: options.executionId,
    toolId: options.toolId,
    toolName: options.toolName,
    assistantId: options.assistantId,
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    triggerKind: options.triggerKind,
    ...(options.triggerKey ? { triggerKey: options.triggerKey } : {}),
    input: options.input,
    config,
    inputHash: approvalDigest(options.input),
    configHash: approvalDigest(config),
    status: "pending",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttl).toISOString(),
  };
}

/** Whether the record's window has closed at `now`. */
export function isExpired(
  approval: PendingApproval,
  now: Date = new Date(),
): boolean {
  const expires = Date.parse(approval.expiresAt);
  return Number.isFinite(expires) && expires <= now.getTime();
}

/**
 * Whether the bound configuration still matches the one the card showed.
 *
 * Input is the payload the user form submitted and does not drift; the config is
 * the operator-owned half, and it is what an admin can change between the card
 * being rendered and being answered. Comparing it is the check that matters — a
 * changed input would be a different request, not a stale approval.
 */
export function staleFields(
  approval: PendingApproval,
  config: Record<string, unknown>,
): Array<"config"> {
  return approvalDigest(config) !== approval.configHash ? ["config"] : [];
}

/** Why a pending record can no longer be approved, or undefined when it can. */
export function approvalBlocker(
  approval: PendingApproval,
  now: Date = new Date(),
): string | undefined {
  if (approval.status === "approved")
    return "This run has already been approved.";
  if (approval.status === "rejected") return "This run was rejected.";
  if (approval.status === "expired")
    return "This approval expired before it was answered.";
  if (approval.status === "stale")
    return (
      approval.reason ||
      "The input or configuration changed after this card was shown."
    );
  if (isExpired(approval, now))
    return `This approval expired at ${approval.expiresAt}.`;
  return undefined;
}
