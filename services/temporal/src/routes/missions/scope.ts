import { Request } from "express";
import {
  Stage7Error,
  httpRequest,
  interServiceTimeoutMs,
  requestTenantId,
  requestUserId,
} from "@stage7/shared";

/**
 * Mission route scope enforcement (multi-tenancy + OD-25 D2).
 *
 * A request that carries verified identity headers is scoped to its tenant and
 * user; a service caller (no identity) is unscoped and sees the deployment, as
 * internal dispatchers always did.
 */

export function validateServiceUrl(url: string | undefined): URL | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return null;
    if (parsed.username || parsed.password) return null;
    const hostname = parsed.hostname.toLowerCase();
    if (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") ||
      hostname.endsWith(".internal")
    ) {
      return null;
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
      const parts = hostname.split(".").map(Number);
      if (parts.some((p) => p > 255)) return null;
      if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return null;
      if (parts[0] === 192 && parts[1] === 168) return null;
      if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return null;
      if (parts[0] === 169 && parts[1] === 254) return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** The scope a user-facing mission read/control route may act in. */
export interface MissionScope {
  tenantId?: string;
  owner?: string;
}

export function missionScope(req: Request): MissionScope {
  const tenantId = requestTenantId(req);
  const owner = requestUserId(req);
  return { ...(tenantId ? { tenantId } : {}), ...(owner ? { owner } : {}) };
}

export function isScoped(scope: MissionScope): boolean {
  return Boolean(scope.tenantId || scope.owner);
}

/**
 * The persisted mission record for this workflow, as seen from the caller's
 * scope — or undefined when it does not exist there. The artifacts service is
 * the source of the mission's tenantId/createdBy, so it is queried with the
 * same identity headers the caller presented.
 */
export async function scopedMissionRecord(
  workflowId: string,
  scope: MissionScope,
  artifactsBase: URL | null,
): Promise<Record<string, unknown> | undefined> {
  if (!isScoped(scope)) return undefined; // unscoped callers act without this check
  if (!artifactsBase) {
    throw new Stage7Error(
      "Mission scope cannot be verified: artifacts service is not configured",
      503,
    );
  }
  const missionId = workflowId.startsWith("mission-")
    ? workflowId.slice(8)
    : workflowId;
  try {
    const response = await httpRequest(
      `${artifactsBase.origin}/api/artifacts/missions/${encodeURIComponent(missionId)}`,
      {
        timeoutMs: interServiceTimeoutMs(),
        headers: {
          ...(scope.tenantId ? { "x-stage7-tenant-id": scope.tenantId } : {}),
          ...(scope.owner ? { "x-stage7-user-id": scope.owner } : {}),
        },
      },
    );
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Stage7Error("Mission scope could not be verified", 503);
    }
    const record = await response.json();
    return record && typeof record === "object"
      ? (record as Record<string, unknown>)
      : undefined;
  } catch (err) {
    if (err instanceof Stage7Error) throw err;
    throw new Stage7Error("Mission scope could not be verified", 503);
  }
}

/**
 * Refuses a mission control/read action on a mission outside the caller's
 * scope. A miss is reported as 404 so the endpoint does not confirm that a
 * foreign mission exists.
 */
export async function assertMissionInScope(
  req: Request,
  workflowId: string,
  artifactsBase: URL | null,
): Promise<void> {
  const scope = missionScope(req);
  if (!isScoped(scope)) return;
  const record = await scopedMissionRecord(workflowId, scope, artifactsBase);
  if (!record) {
    throw Stage7Error.notFound("Mission not found");
  }
}

/** Narrows the unscoped mission listing to the caller's tenant/user. */
export function filterMissionsForScope(
  req: Request,
  missions: unknown[],
): unknown[] {
  const scope = missionScope(req);
  if (!isScoped(scope)) return missions;
  return missions.filter((mission) => {
    const record = mission as unknown as {
      tenantId?: string;
      createdBy?: string;
    };
    if (scope.tenantId && record.tenantId !== scope.tenantId) return false;
    if (scope.owner && record.createdBy && record.createdBy !== scope.owner)
      return false;
    return true;
  });
}
