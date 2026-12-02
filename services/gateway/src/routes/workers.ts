import express, { Router, Request, Response } from 'express';
import httpProxy from 'http-proxy';
import { asyncHandler, requireTenantContext, Stage7Error, logger, httpRequest, interServiceTimeoutMs } from '@stage7/shared';

const WORKER_POOL_URL = process.env.WORKER_POOL_URL || 'http://worker-pool:3200';
const proxy = httpProxy.createProxyServer({
  target: WORKER_POOL_URL,
  changeOrigin: true,
});

const router: Router = Router();
router.use(requireTenantContext());

router.use((req: Request, res: Response, next: Function) => {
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
