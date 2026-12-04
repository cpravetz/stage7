import { NextFunction, Request, RequestHandler, Response } from 'express';

/** The header the gateway stamps from the verified JWT `sub` (OD-25 D1). */
export const STAGE7_USER_HEADER = 'x-stage7-user-id';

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
    const authenticatedTenant = (req.headers['x-stage7-tenant-id'] || '').toString().trim();
    // The gateway overwrites this header from the verified token sub, so it is
    // a fact; a body/query value is a claim and is never consulted for it.
    const authenticatedUser = (req.headers['x-stage7-user-id'] || '').toString().trim();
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
