import { NextFunction, Request, RequestHandler, Response } from 'express';

/** The header the gateway stamps from the verified JWT `sub` (OD-25 D1). */
export const STAGE7_USER_HEADER = 'x-stage7-user-id';
/** The header the gateway stamps from the verified JWT tenant claim. */
export const STAGE7_TENANT_HEADER = 'x-stage7-tenant-id';
/** The header the gateway stamps from the verified JWT organization claim. */
export const STAGE7_ORG_HEADER = 'x-stage7-org-id';
/**
 * The header the gateway stamps from the verified token's role list (join with
 * a comma). It is how internal services tell an operator/admin caller apart
 * from a plain user without every call carrying the raw JWT.
 */
export const STAGE7_ROLES_HEADER = 'x-stage7-roles';

/** The tenant a request is scoped to its authenticated identity has none. */
const TENANT_HEADER_KEY = 'tenantId';

/** Roles that may reach deployment-wide (cross-tenant) administrative surface. */
export const ADMIN_ROLES = ['admin', 'superadmin', 'operator'] as const;

/**
 * The verified user on a request, as captured by {@link requireTenantContext}
 * from the gateway-stamped header. Never trust a body value for this: the
 * header is overwritten from the token upstream, the body is not.
 */
export function requestUserId(req: Request): string | undefined {
  const userId = (req as Request & { userId?: unknown }).userId;
  return typeof userId === 'string' && userId.trim() ? userId.trim() : undefined;
}

export function requireTenantContext(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const authenticatedTenant = (req.headers[STAGE7_TENANT_HEADER] || '').toString().trim();
    // The gateway overwrites this header from the verified token sub, so it is
    // a fact; a body/query value is a claim and is never consulted for it.
    const authenticatedUser = (req.headers[STAGE7_USER_HEADER] || '').toString().trim();
    const authenticatedOrg = (req.headers[STAGE7_ORG_HEADER] || '').toString().trim();
    if (authenticatedOrg) {
      (req as Request & { orgId?: string }).orgId = authenticatedOrg;
    }
    const roles = (req.headers[STAGE7_ROLES_HEADER] || '').toString()
      .split(',')
      .map((role) => role.trim())
      .filter(Boolean);
    (req as Request & { roles?: string[] }).roles = roles;
    if (authenticatedUser) {
      (req as Request & { userId?: string }).userId = authenticatedUser;
    }
    const bodyTenant = (req.body && typeof req.body === 'object' && (req.body as any).tenantId)
      ? (req.body as any).tenantId.toString().trim()
      : '';
    const queryTenant = typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '';

    if (authenticatedTenant) {
      if (bodyTenant && bodyTenant !== authenticatedTenant) {
        res.status(403).json({ error: 'Tenant mismatch', code: 'TENANT_MISMATCH' });
        return;
      }
      if (queryTenant && queryTenant !== authenticatedTenant) {
        res.status(403).json({ error: 'Tenant mismatch', code: 'TENANT_MISMATCH' });
        return;
      }
      (req as any).tenantId = authenticatedTenant;
    } else if (bodyTenant) {
      (req as any).tenantId = bodyTenant;
    } else if (queryTenant) {
      (req as any).tenantId = queryTenant;
    }

    next();
  };
}

export function assertTenantMatch(reqTenant: string, resourceTenant: string): boolean {
  return reqTenant === resourceTenant;
}

/**
 * The tenant a request has been verified against, or undefined when the caller
 * is a service-to-service (unauthenticated at the gateway) caller.
 */
export function requestTenantId(req: Request): string | undefined {
  const tenant = (req as Request & { tenantId?: unknown }).tenantId;
  return typeof tenant === 'string' && tenant.trim() ? tenant.trim() : undefined;
}

/** Roles the gateway attached to this request (empty for service callers). */
export function requestRoles(req: Request): string[] {
  const roles = (req as Request & { roles?: unknown }).roles;
  return Array.isArray(roles) ? roles.filter((r): r is string => typeof r === 'string') : [];
}

/** True when the gateway-verified token carries any administrative role. */
export function isAdminRequest(req: Request): boolean {
  const roles = requestRoles(req);
  return roles.some((role) => (ADMIN_ROLES as readonly string[]).includes(role.toLowerCase()));
}

/**
 * The owner scope for a read: a request with no verified user (an internal
 * service caller — scheduler, mission runner, event dispatcher) is unscoped and
 * keeps seeing the deployment's data; a user request never is.
 */
export function ownerScope(req: Request): string | undefined {
  return requestUserId(req);
}

/**
 * Refuses the request when the caller carries a verified user identity but no
 * tenant claim — an anonymous value we cannot safely scope. Service-to-service
 * callers (no identity headers) pass through, since they were never subject to
 * the gateway's auth gate.
 */
export function requireAuthenticatedContext(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const hasIdentity = Boolean(requestUserId(req));
    if (hasIdentity && !requestTenantId(req)) {
      res.status(403).json({ error: 'Tenant context is required', code: 'TENANT_CONTEXT_MISSING' });
      return;
    }
    next();
  };
}

/**
 * An administrative endpoint. Only the gateway-verified token's roles can open
 * it; a request that presents an identity without an admin role is refused with
 * 403 so its existence is still visible. Service callers without identity are
 * admitted (they were never gated by the gateway).
 */
export function requireAdmin(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!requestUserId(req)) {
      next();
      return;
    }
    if (!isAdminRequest(req)) {
      res.status(403).json({ error: 'Administrator role required', code: 'ADMIN_REQUIRED' });
      return;
    }
    next();
  };
}

/** keystroke helper used by callers that build a tenant-scoped Mongo filter. */
export function tenantFilter(req: Request): Record<string, unknown> {
  const tenant = requestTenantId(req);
  return tenant ? { [TENANT_HEADER_KEY]: tenant } : {};
}
