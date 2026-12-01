import { NextFunction, Request, RequestHandler, Response } from 'express';

export function requireTenantContext(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const authenticatedTenant = (req.headers['x-stage7-tenant-id'] || '').toString().trim();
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
