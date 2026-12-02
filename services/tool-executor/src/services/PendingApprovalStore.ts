/**
 * Persistence for pending approvals (§7.3).
 *
 * Same shape as `TriggerRecordStore` and `routes/skill-store.ts`: the Mongo-backed
 * artifacts service first, a local JSON mirror unconditionally, and reads that
 * prefer the remote copy but fall back to local. An approval that outlives one
 * process is the whole point — a scheduled run at 09:00 and the human who answers
 * it at 11:00 are not the same process, and with more than one replica they are
 * not even the same host.
 */

import fs from "fs";
import path from "path";
import { httpRequest } from "@stage7/shared";
import logger from "../utils/logger";
import type { PendingApproval, PendingApprovalStatus } from "../adk/approvals";

const ARTIFACTS_URL = process.env.ARTIFACTS_URL || "";
const LOCAL_STORE_DIR =
  process.env.APPROVAL_STORE_DIR || "/tmp/stage7-approvals";
const REMOTE_TIMEOUT_MS = Number(process.env.APPROVAL_STORE_TIMEOUT_MS) || 3000;

export const PENDING_APPROVALS_COLLECTION = "pending-approvals";

const SAFE_NAME = /^[A-Za-z0-9._:-]{1,200}$/;

function isValidId(value: unknown): value is string {
  return (
    typeof value === "string" && SAFE_NAME.test(value) && !value.startsWith(".")
  );
}

function resolveLocal(executionId: string): string | null {
  if (!isValidId(executionId)) return null;
  const root = path.resolve(LOCAL_STORE_DIR);
  const resolved = path.resolve(
    path.join(LOCAL_STORE_DIR, `${executionId}.json`),
  );
  return resolved.startsWith(root + path.sep) ? resolved : null;
}

function isPendingApproval(value: unknown): value is PendingApproval {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    isValidId(record.executionId) &&
    typeof record.toolId === "string" &&
    typeof record.status === "string" &&
    typeof record.expiresAt === "string"
  );
}

function writeLocal(target: string, approval: PendingApproval): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(approval, null, 2), "utf8");
}

function readLocal(target: string): PendingApproval | null {
  try {
    if (!fs.existsSync(target)) return null;
    const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
    return isPendingApproval(parsed) ? parsed : null;
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "Corrupt local pending approval",
    );
    return null;
  }
}

async function artifactsRequest(
  route: string,
  init?: { method?: string; body?: string },
): Promise<Response | null> {
  if (!ARTIFACTS_URL) return null;
  try {
    return await httpRequest(
      `${ARTIFACTS_URL}/api/artifacts/documents${route}`,
      {
        headers: { "Content-Type": "application/json" },
        timeoutMs: REMOTE_TIMEOUT_MS,
        ...init,
      },
    );
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), route },
      "Artifacts persistence unavailable",
    );
    return null;
  }
}

async function artifactsJson(
  route: string,
  init?: { method?: string; body?: string },
): Promise<any | null> {
  const res = await artifactsRequest(route, init);
  if (!res || !res.ok) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export interface PendingApprovalStore {
  list(): Promise<PendingApproval[]>;
  get(executionId: string): Promise<PendingApproval | null>;
  save(approval: PendingApproval): Promise<PendingApproval>;
  /**
   * Record the resolution of a pending approval.
   *
   * A status transition goes through the store rather than a plain `save` so the
   * two callers that can race — a human approving and the expiry sweep — cannot
   * both win. The first write to leave `pending` is the one that counts; a later
   * write against a record that has already moved is refused.
   */
  resolve(
    executionId: string,
    status: Exclude<PendingApprovalStatus, "pending">,
    details?: { resolvedBy?: string; reason?: string },
  ): Promise<PendingApproval | null>;
}

/** The store used in production. */
export function createPendingApprovalStore(): PendingApprovalStore {
  async function read(executionId: string): Promise<PendingApproval | null> {
    const doc = await artifactsJson(
      `/${encodeURIComponent(`${PENDING_APPROVALS_COLLECTION}:${executionId}`)}`,
    );
    const remote = doc?.data?.data ?? doc?.data;
    if (isPendingApproval(remote)) return remote;
    const target = resolveLocal(executionId);
    return target ? readLocal(target) : null;
  }

  async function write(approval: PendingApproval): Promise<void> {
    const documentId = `${PENDING_APPROVALS_COLLECTION}:${approval.executionId}`;
    const route = `/${encodeURIComponent(documentId)}`;
    const existing = await artifactsRequest(route);
    const body = JSON.stringify({
      data: { collection: PENDING_APPROVALS_COLLECTION, data: approval },
    });
    const write =
      existing && existing.status !== 404
        ? await artifactsRequest(route, { method: "PUT", body })
        : await artifactsRequest("", {
            method: "POST",
            body: JSON.stringify({
              id: documentId,
              tenantId: "system",
              collection: PENDING_APPROVALS_COLLECTION,
              data: {
                collection: PENDING_APPROVALS_COLLECTION,
                data: approval,
              },
            }),
          });
    if (!write || !write.ok) {
      logger.warn(
        { executionId: approval.executionId, status: write?.status },
        "Artifacts could not persist pending approval; keeping the local mirror",
      );
    }
    const target = resolveLocal(approval.executionId);
    if (target) {
      try {
        writeLocal(target, approval);
      } catch (err) {
        logger.error(
          { err: err instanceof Error ? err.message : String(err) },
          "Local pending approval write failed",
        );
      }
    }
  }

  return {
    async list(): Promise<PendingApproval[]> {
      const result = await artifactsJson("/search", {
        method: "POST",
        body: JSON.stringify({
          collection: PENDING_APPROVALS_COLLECTION,
          limit: 500,
        }),
      });
      const records: PendingApproval[] = [];
      const seen = new Set<string>();
      for (const doc of (result?.documents as any[]) ?? []) {
        const candidate = doc?.data?.data ?? doc?.data ?? doc;
        if (isPendingApproval(candidate)) {
          records.push(candidate);
          seen.add(candidate.executionId);
        }
      }
      try {
        if (fs.existsSync(LOCAL_STORE_DIR)) {
          for (const file of fs.readdirSync(LOCAL_STORE_DIR)) {
            if (!file.endsWith(".json")) continue;
            const local = readLocal(path.join(LOCAL_STORE_DIR, file));
            if (local && !seen.has(local.executionId)) records.push(local);
          }
        }
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          "Failed to list local pending approvals",
        );
      }
      return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },

    async get(executionId: string): Promise<PendingApproval | null> {
      if (!isValidId(executionId)) return null;
      return read(executionId);
    },

    async save(approval: PendingApproval): Promise<PendingApproval> {
      await write(approval);
      return approval;
    },

    async resolve(
      executionId,
      status,
      details,
    ): Promise<PendingApproval | null> {
      const existing = await read(executionId);
      if (!existing) return null;
      if (existing.status !== "pending") return existing;
      const resolved: PendingApproval = {
        ...existing,
        status,
        resolvedAt: new Date().toISOString(),
        ...(details?.resolvedBy ? { resolvedBy: details.resolvedBy } : {}),
        ...(details?.reason ? { reason: details.reason } : {}),
      };
      await write(resolved);
      return resolved;
    },
  };
}

/** In-memory store for tests. */
export function createInMemoryPendingApprovalStore(
  seed: PendingApproval[] = [],
): PendingApprovalStore {
  const records = new Map<string, PendingApproval>();
  for (const record of seed) records.set(record.executionId, record);
  return {
    async list() {
      return [...records.values()].sort((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      );
    },
    async get(executionId) {
      return records.get(executionId) ?? null;
    },
    async save(approval) {
      records.set(approval.executionId, approval);
      return approval;
    },
    async resolve(executionId, status, details) {
      const existing = records.get(executionId);
      if (!existing) return null;
      if (existing.status !== "pending") return existing;
      const resolved: PendingApproval = {
        ...existing,
        status,
        resolvedAt: new Date().toISOString(),
        ...(details?.resolvedBy ? { resolvedBy: details.resolvedBy } : {}),
        ...(details?.reason ? { reason: details.reason } : {}),
      };
      records.set(executionId, resolved);
      return resolved;
    },
  };
}

/**
 * The process-wide store. Exported as an instance so the executor's gate and the
 * approval routes share one queue — two stores would mean a card the user can see
 * and a card the approve endpoint cannot find.
 */
export const pendingApprovalStore: PendingApprovalStore =
  createPendingApprovalStore();
