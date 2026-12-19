import request from 'supertest';
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import surfaceRoutes, {
  probeUrl,
  probeTimeoutMs,
  probeSurfaceReachability,
  DEFAULT_PROBE_TIMEOUT_MS,
} from '../routes/surfaces';

/**
 * OD-46 Part 3: the generalized surface probe must report reachable only when
 * the surface's target actually answers, must degrade to an unreachable
 * verdict (never a crash) when it does not, and must 404 for a surface with
 * no configured probe target. The liveness-not-auth limitation is documented
 * behavior and is pinned here: the probe target is the surface's
 * unauthenticated web origin and the probe sends no credentials, so a
 * revoked connection's auth state is invisible to this verdict.
 */

describe('Gateway surface probe route', () => {
  let app: express.Application;
  let stub: http.Server;
  let stubUrl: string;
  let stubHits: number;
  const savedEnv: Record<string, string | undefined> = {};

  const startStub = async (handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ server: http.Server; url: string }> => {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { server, url: `http://127.0.0.1:${port}` };
  };

  const setEnv = (key: string, value: string | undefined): void => {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  beforeAll(async () => {
    ({ server: stub, url: stubUrl } = await startStub((req, res) => {
      stubHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    }));
    app = express();
    // Mount mirrors the production index: /api/gateway/surfaces, beside the
    // gateway router.
    app.use('/api/gateway/surfaces', surfaceRoutes);
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  });

  beforeEach(() => {
    stubHits = 0;
    setEnv('HAUX_REVIEW_PROBE_URL', stubUrl);
    delete process.env.HAUX_REVIEW_PROBE_TIMEOUT_MS;
  });

  it('reports reachable when the surface answers on the probe target', async () => {
    const res = await request(app).get('/api/gateway/surfaces/review/health');
    expect(res.status).toBe(200);
    expect(res.body.surface.id).toBe('review');
    expect(res.body.surface.status).toBe('reachable');
    expect(res.body.surface.target).toBe(stubUrl);
    expect(res.body.surface.checkedAt).toBeTruthy();
    expect(stubHits).toBe(1);
  });

  it('reports unreachable — not a crash — when the surface does not answer', async () => {
    setEnv('HAUX_REVIEW_PROBE_URL', 'http://127.0.0.1:1'); // nothing listens there
    const res = await request(app).get('/api/gateway/surfaces/review/health');
    expect(res.status).toBe(200);
    expect(res.body.surface.status).toBe('unreachable');
    expect(res.body.surface.detail).toBeTruthy();
  });

  it('reports unreachable when the probe target responds non-ok', async () => {
    const { server, url: badUrl } = await startStub((req, res) => {
      res.writeHead(502);
      res.end('bad gateway');
    });
    setEnv('HAUX_REVIEW_PROBE_URL', badUrl);
    try {
      const res = await request(app).get('/api/gateway/surfaces/review/health');
      expect(res.status).toBe(200);
      expect(res.body.surface.status).toBe('unreachable');
      expect(res.body.surface.detail).toContain('502');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('documents liveness-not-auth: auth health is invisible to the probe', async () => {
    // The probe target is the surface's unauthenticated web origin and the
    // probe sends no credentials, so a revoked connection's 401 never shows
    // up here — the probe judges the web origin's liveness, not the
    // connection's auth. Pinned as documented behavior, not hidden.
    const { server, url: revokedUrl } = await startStub((req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid connection key' }));
    });
    setEnv('HAUX_REVIEW_PROBE_URL', revokedUrl);
    try {
      const res = await request(app).get('/api/gateway/surfaces/review/health');
      expect(res.status).toBe(200);
      expect(res.body.surface.status).toBe('unreachable');
      expect(res.body.surface.detail).toContain('401');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('answers 404 for a surface id with no configured probe target', async () => {
    const res = await request(app).get('/api/gateway/surfaces/nonexistent/health');
    expect(res.status).toBe(404);
    expect(res.body.error).toContain('nonexistent');
    expect(stubHits).toBe(0);
  });

  it('respects the configured probe timeout', async () => {
    setEnv('HAUX_REVIEW_PROBE_TIMEOUT_MS', '1500');
    expect(probeTimeoutMs('review')).toBe(1500);
    const started = Date.now();
    const outcome = await probeSurfaceReachability('http://127.0.0.1:1', probeTimeoutMs('review'));
    expect(outcome.reachable).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('falls back to the default timeout when unset or invalid', () => {
    delete process.env.HAUX_REVIEW_PROBE_TIMEOUT_MS;
    expect(probeTimeoutMs('review')).toBe(DEFAULT_PROBE_TIMEOUT_MS);
    setEnv('HAUX_REVIEW_PROBE_TIMEOUT_MS', 'not-a-number');
    expect(probeTimeoutMs('review')).toBe(DEFAULT_PROBE_TIMEOUT_MS);
    setEnv('HAUX_REVIEW_PROBE_TIMEOUT_MS', '0');
    expect(probeTimeoutMs('review')).toBe(DEFAULT_PROBE_TIMEOUT_MS);
    setEnv('HAUX_REVIEW_PROBE_TIMEOUT_MS', '-5');
    expect(probeTimeoutMs('review')).toBe(DEFAULT_PROBE_TIMEOUT_MS);
  });

  it('strips trailing slashes from a configured probe URL', () => {
    setEnv('HAUX_REVIEW_PROBE_URL', 'http://haux:5173///');
    expect(probeUrl('review')).toBe('http://haux:5173');
  });

  it('never throws for a probe failure inside probeSurfaceReachability', async () => {
    const outcome = await probeSurfaceReachability('http://127.0.0.1:1', 500);
    expect(outcome).toEqual({ reachable: false, detail: expect.any(String) });
  });
});
