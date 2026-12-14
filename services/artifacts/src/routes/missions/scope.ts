import { artifactsService as service } from '../../services/ArtifactsService';
import { asyncHandler, Stage7Error } from '@stage7/shared';
import type { NextFunction, Request, Response } from 'express';

export const persistenceGuard = asyncHandler(async (_req, _res, next) => {
  await service.ready();
  if (!service.isPersistenceAvailable()) {
    throw new Stage7Error('Artifacts persistence is unavailable; refusing volatile storage', 503);
  }
  next();
});

export const tenantGuard = (req: Request, res: Response, next: NextFunction) => {
  const authenticatedTenant = typeof req.headers['x-stage7-tenant-id'] === 'string'
    ? req.headers['x-stage7-tenant-id'].trim()
    : '';
  const bodyTenant = req.body && typeof req.body === 'object' && typeof (req.body as any).tenantId === 'string'
    ? (req.body as any).tenantId.trim()
    : '';
  const queryTenant = typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '';
  if (authenticatedTenant && ((bodyTenant && bodyTenant !== authenticatedTenant) || (queryTenant && queryTenant !== authenticatedTenant))) {
    res.status(403).json({ error: 'Tenant mismatch', code: 'TENANT_MISMATCH' });
    return;
  }
  // A request carrying an identity but no verified tenant cannot be scoped and
  // is refused rather than falling back to the unfiltered deployment query.
  if (typeof req.headers['x-stage7-user-id'] === 'string' && req.headers['x-stage7-user-id'].trim() && !authenticatedTenant) {
    res.status(403).json({ error: 'Tenant context is required', code: 'TENANT_CONTEXT_MISSING' });
    return;
  }
  next();
};

/**
 * The mission scope of the request (multi-tenancy + OD-25 D2 ownership).
 *
 * The tenant is a verified fact from the gateway header; the owner is the
 * verified user. A service-to-service caller (no identity headers at all: the
 * mission runner, the scheduler, the event dispatcher) is unscoped and keeps
 * operating on the whole deployment. Any identified caller is scoped, so a
 * user in one tenant can never read, mutate, or attach artifacts to another
 * tenant's — or another user's — mission.
 */
export function missionScope(req: { headers: Record<string, unknown> }): { tenantId?: string; owner?: string } {
  const header = req.headers['x-stage7-tenant-id'];
  const tenantId = typeof header === 'string' && header.trim() ? header.trim() : undefined;
  const user = req.headers['x-stage7-user-id'];
  const owner = typeof user === 'string' && user.trim() ? user.trim() : undefined;
  if (!tenantId) return { owner }; // unscoped service caller: no tenant, no owner filter
  return { tenantId, owner };
}

/**
 * Guards a mission-scoped route: an unscoped service caller passes, a scoped
 * caller whose mission is not in its scope gets 404 (a 403 would confirm the
 * mission exists). The mission must already exist in the requested scope.
 */
export function requireMissionInScope() {
  return asyncHandler(async (req: any, _res, next) => {
    const { tenantId, owner } = missionScope(req);
    if (!tenantId && !owner) {
      next();
      return;
    }
    const missionId = req.params.missionId as string;
    const owned = await service.missionOwnedBy(missionId, tenantId, owner);
    if (!owned) {
      throw Stage7Error.notFound('Mission not found');
    }
    next();
  });
}
