import request from 'supertest';
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import auxRoutes, { auxProbeUrl, auxProbeTimeoutMs, probeAuxReachability } from '../routes/aux';

/**
 * OD-39 D1: the gateway's AUX reachability probe must report reachable only
 * when the AUX stack actually answers on mcs_network, and must degrade to an
 * unreachable verdict (never a crash) when it does not — the AUX tab's
 * placeholder state depends on this shape.
 */

describe('Gateway AUX probe route', () => {
  let app: express.Application;
  let auxStub: http.Server;
  let auxUrl: string;
  let previousProbeUrl: string | undefined;
  let previousTimeout: string | undefined;
  let stubHits: number;

  const startStub = async (handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ server: http.Server; url: string }> => {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { server, url: `http://127.0.0.1:${port}` };
  };

  beforeAll(async () => {
    ({ server: auxStub, url: auxUrl } = await startStub((req, res) => {
      stubHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    }));
    previousProbeUrl = process.env.AUX_PROBE_URL;
    process.env.AUX_PROBE_URL = auxUrl;
    app = express();
    // Mount mirrors the production index: /api/gateway/aux, beside the
    // gateway router.
    app.use('/api/gateway/aux', auxRoutes);
  });

  afterAll(async () => {
    if (previousProbeUrl === undefined) delete process.env.AUX_PROBE_URL;
    else process.env.AUX_PROBE_URL = previousProbeUrl;
    if (previousTimeout === undefined) delete process.env.AUX_PROBE_TIMEOUT_MS;
    await new Promise<void>((resolve) => auxStub.close(() => resolve()));
  });

  beforeEach(() => {
    stubHits = 0;
    delete process.env.AUX_PROBE_TIMEOUT_MS;
  });

  it('reports reachable when AUX answers on the probe target', async () => {
    const res = await request(app).get('/api/gateway/aux/health');
    expect(res.status).toBe(200);
    expect(res.body.aux.status).toBe('reachable');
    expect(res.body.aux.target).toBe(auxUrl);
    expect(stubHits).toBe(1);
  });

  it('reports unreachable — not a crash — when AUX does not answer', async () => {
    process.env.AUX_PROBE_URL = 'http://127.0.0.1:1'; // nothing listens there
    try {
      const res = await request(app).get('/api/gateway/aux/health');
      expect(res.status).toBe(200);
      expect(res.body.aux.status).toBe('unreachable');
      expect(res.body.aux.detail).toBeTruthy();
    } finally {
      process.env.AUX_PROBE_URL = auxUrl;
    }
  });

  it('reports unreachable when the probe target responds non-ok', async () => {
    const { server, url: badUrl } = await startStub((req, res) => {
      res.writeHead(502);
      res.end('bad gateway');
    });
    process.env.AUX_PROBE_URL = badUrl;
    try {
      const res = await request(app).get('/api/gateway/aux/health');
      expect(res.status).toBe(200);
      expect(res.body.aux.status).toBe('unreachable');
      expect(res.body.aux.detail).toContain('502');
    } finally {
      process.env.AUX_PROBE_URL = auxUrl;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('respects the configured probe timeout', async () => {
    process.env.AUX_PROBE_TIMEOUT_MS = '1500';
    expect(auxProbeTimeoutMs()).toBe(1500);
    const started = Date.now();
    const outcome = await probeAuxReachability('http://127.0.0.1:1', auxProbeTimeoutMs());
    expect(outcome.reachable).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('falls back to the default probe URL and timeout when unset', () => {
    delete process.env.AUX_PROBE_URL;
    expect(auxProbeUrl()).toBe('http://aux-web:5173');
    expect(auxProbeTimeoutMs()).toBe(3000);
    // trailing slashes are stripped from a configured URL
    process.env.AUX_PROBE_URL = 'http://aux-web:5173///';
    expect(auxProbeUrl()).toBe('http://aux-web:5173');
    process.env.AUX_PROBE_URL = auxUrl;
  });

  it('never throws for a probe failure inside probeAuxReachability', async () => {
    const outcome = await probeAuxReachability('http://127.0.0.1:1', 500);
    expect(outcome).toEqual({ reachable: false, detail: expect.any(String) });
  });
});
