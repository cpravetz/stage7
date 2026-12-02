import express from 'express';
import request from 'supertest';
import { requestId } from '@stage7/shared';
import proxyRoutes from '../routes/proxy';
import { gatewayProxy } from '../utils/sharedInstances';

/**
 * OD-19 D4: when an upstream is unreachable, the gateway answers 502 with
 * { error, service, requestId } — no `details` field in production and no
 * internal host:port from http-proxy error messages (the audited active leak).
 */

describe('gateway 502 responses do not leak upstream details (OD-19 D4)', () => {
  const previousEnv = process.env.NODE_ENV;
  const app = express();
  app.use(requestId());
  app.use(proxyRoutes);

  beforeAll(() => {
    process.env.NODE_ENV = 'production';
    gatewayProxy.registerProxy('brain', 'http://127.0.0.1:1');
  });

  afterAll(() => {
    process.env.NODE_ENV = previousEnv;
  });

  it('answers 502 with service and requestId, without details or internal host:port', async () => {
    const res = await request(app).get('/brain/health');

    expect(res.status).toBe(502);
    expect(res.body.error).toBe('Bad gateway');
    expect(res.body.service).toBe('brain');
    expect(typeof res.body.requestId).toBe('string');
    expect(res.body).not.toHaveProperty('details');
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('ECONNREFUSED');
    expect(body).not.toContain('127.0.0.1');
    expect(res.headers['x-request-id']).toEqual(expect.any(String));
  });
});
