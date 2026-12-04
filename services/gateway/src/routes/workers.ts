import express, { Router, Request, Response, NextFunction } from 'express';
import httpProxy from 'http-proxy';
import { asyncHandler, requireTenantContext, requireServiceToken, Stage7Error, logger, httpRequest, interServiceTimeoutMs } from '@stage7/shared';
import { stampIdentityHeaders } from './proxy';

const WORKER_POOL_URL = process.env.WORKER_POOL_URL || 'http://worker-pool:3200';
const proxy = httpProxy.createProxyServer({
  target: WORKER_POOL_URL,
  changeOrigin: true,
});

const router: Router = Router();
router.use(requireTenantContext());

const requireToken = requireServiceToken();

/**
 * Bearer-gate every proxied worker-pool call and stamp the verified token's
 * identity onto the same headers the generic service proxy uses (OD-25 D1).
 * Worker-pool scopes skill-run storage to this identity — a run proxied
 * without it executes ownerless, and the user's later user-scoped picker
 * reads never see what it saved. The direct assistant-registration POST is
 * excluded: it is a service-to-service bootstrap call, not a user request.
 */
const workerAuthGate = (req: Request, res: Response, next: NextFunction): void => {
  if (req.path === '/assistants' && req.method === 'POST') {
    next();
    return;
  }
  requireToken(req, res, () => {
    stampIdentityHeaders(req);
    next();
  });
};

router.use(workerAuthGate);

router.use((req: Request, res: Response, next: NextFunction) => {
  if (req.path === '/assistants' && req.method === 'POST') {
    next();
    return;
  }
  req.url = '/api/workers' + req.url;
  proxy.web(req, res, undefined, (err: any) => {
    logger.error({ err: err.message, url: req.url }, 'Worker pool proxy failed');
    if (!res.headersSent) {
      res.status(502).json({ error: 'Bad gateway', details: err.message });
    }
  });
});

router.post('/assistants', express.json({ limit: '50mb' }), asyncHandler(async (req: Request, res: Response) => {
  const response = await httpRequest(`${WORKER_POOL_URL}/api/workers/assistants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req.body),
    timeoutMs: interServiceTimeoutMs(),
  });
  const data = await response.json();
  res.status(response.status).json(data);
}));

export default router;
