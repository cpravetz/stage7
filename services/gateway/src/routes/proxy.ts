import { NextFunction, Router, Request, Response } from 'express';
import { gatewayProxy } from '../utils/sharedInstances';
import { asyncHandler, Stage7Error, healthRouter, isProduction, logger, requireServiceToken, stripTrailingSlashes } from '@stage7/shared';
import rateLimit from 'express-rate-limit';

const router: Router = Router();

const requireToken = requireServiceToken();

/**
 * Proxy paths that must stay reachable without a stage7 bearer: public auth
 * and health probes, plus Haux's independently authenticated reference lookup.
 */
const PUBLIC_PROXY_PATHS = new Set([
  'auth/login',
  'auth/register',
  'auth/service/auth',
  'auth/refresh',
  'auth/verify',
  'tool-executor/haux/auth-origin',
]);

export const isPublicProxyPath = (serviceId: string, resourcePath: string): boolean => {
  const normalized = stripTrailingSlashes(resourcePath);
  if (normalized === 'health') return true;
  if (serviceId === 'tool-executor' && /^haux\/reference-data\/[A-Za-z0-9_-]+$/.test(normalized)) return true;
  return PUBLIC_PROXY_PATHS.has(`${serviceId}/${normalized}`);
};

const authGate = (req: Request, res: Response, next: NextFunction): void => {
  const resourcePath = (req.params[0] as string | undefined) ?? '';
  if (isPublicProxyPath(req.params.service, resourcePath)) {
    next();
    return;
  }
  requireToken(req, res, () => {
    stampIdentityHeaders(req);
    next();
  });
};

/**
 * Copy the verified token's identity onto the gateway-stamped headers
 * downstream services scope storage by (OD-25 D1). Shared by every gateway
 * proxy path — the generic service proxy and the workers proxy alike — so a
 * request reaches backend services with the same identity headers no matter
 * which route proxied it. Headers are overwritten from the token, never
 * trusted from the wire: a caller cannot forge them.
 */
export const stampIdentityHeaders = (req: Request): void => {
  const payload = req.serviceTokenPayload;
  if (payload?.tenantId) {
    req.headers['x-stage7-tenant-id'] = payload.tenantId;
  }
  if (payload?.orgId) {
    req.headers['x-stage7-org-id'] = payload.orgId;
  }
  if (payload?.sub) {
    req.headers['x-stage7-user-id'] = payload.sub;
  }
  // The role list is the only way an internal service can tell an operator
  // (admin) caller from a plain user without re-verifying the JWT. Always
  // overwritten from the token, never trusted from the wire.
  const roles = Array.isArray(payload?.roles)
    ? payload.roles.filter((role): role is string => typeof role === 'string' && role.trim().length > 0)
    : [];
  if (roles.length > 0) {
    req.headers['x-stage7-roles'] = roles.join(',');
  } else {
    delete req.headers['x-stage7-roles'];
  }
};

/**
 * Burst protection at the public edge: the gateway is the only externally
 * reachable surface, and auth-verification traffic is otherwise unbounded.
 * The default in-memory store suits the single-container deployment; switch
 * to a shared Redis store if the gateway ever runs multi-instance.
 */
export const createProxyRateLimiter = (limit: number): ReturnType<typeof rateLimit> =>
  rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
  });

const proxyLimiter = createProxyRateLimiter(
  Number(process.env.GATEWAY_RATE_LIMIT_PER_MINUTE || 300),
);

const rewritePath = (req: any, serviceId: string): string => {
  return `/api${req.url}`;
};

const proxyRequest = async (req: any, res: any, serviceId: string): Promise<void> => {
  const proxyInstance = gatewayProxy.getProxy(serviceId);

  if (!proxyInstance) {
    throw Stage7Error.notFound('Service not registered');
  }

  req.url = rewritePath(req, serviceId);

  await new Promise<void>((resolve, reject) => {
    proxyInstance.web(req, res, undefined, (err: any) => {
      if (err) {
        logger.error({ serviceId, err: err.message }, 'Proxy request failed');
        reject(err);
      } else {
        resolve();
      }
    });
  });
};

const proxyHandler = asyncHandler(async (req: Request, res: Response) => {
  const serviceId = req.params.service as string;
  try {
    await proxyRequest(req, res, serviceId);
  } catch (error) {
    if (!res.headersSent) {
      // OD-19 D4: no err.message in production — http-proxy messages embed
      // internal host:port (e.g. connect ECONNREFUSED 172.18.0.5:4100).
      res.status(502).json({
        error: 'Bad gateway',
        service: serviceId,
        requestId: req.id,
        ...(!isProduction() && error instanceof Error ? { details: error.message } : {}),
      });
    }
  }
});

router.get('/:service/*', proxyLimiter, authGate, proxyHandler);
router.post('/:service/*', proxyLimiter, authGate, proxyHandler);
router.put('/:service/*', proxyLimiter, authGate, proxyHandler);
router.delete('/:service/*', proxyLimiter, authGate, proxyHandler);
router.patch('/:service/*', proxyLimiter, authGate, proxyHandler);

router.use(healthRouter({ service: 'proxy' }));

export default router;
