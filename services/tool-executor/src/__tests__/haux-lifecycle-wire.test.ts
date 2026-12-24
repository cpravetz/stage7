/**
 * Haux lifecycle wire-contract suite (OD-54 QA rework).
 *
 * The mock-based connection-api suite fakes the Haux transport, so a wrong
 * request SHAPE (headers/body) never crosses a real server. This suite runs
 * the real `httpRequest` against a real Fastify server shaped like Haux's
 * lifecycle routes (packages/web-server/src/server.ts, v0.13 head 1039e891):
 *
 *   - POST /v1/connections            — register (body required)
 *   - POST /v1/connections/:id/rotate — body OPTIONAL (graceSeconds)
 *   - POST /v1/connections/:id/revoke — no body read
 *
 * Fastify's JSON content-type parser rejects `Content-Type: application/json`
 * with an empty body (FST_ERR_CTP_EMPTY_JSON_BODY) before any handler runs —
 * exactly the live failure QA reproduced. A regression that re-adds the JSON
 * content-type to a bodyless rotate/revoke call fails here with a 502, the
 * same way it fails against live Haux.
 *
 * The artifacts and vault services are minimal local fakes (their wire shapes
 * are not under test); the vault's service identity is stubbed at the token
 * boundary. Every HTTP byte stage7 sends is real.
 */

import fastify, { type FastifyInstance } from 'fastify';
import express from 'express';
import request from 'supertest';

// The vault client derives its Authorization header from the process service
// token; the token mint itself (auth service) is not part of this contract.
jest.mock('../utils/serviceToken', () => ({
  getServiceToken: jest.fn().mockResolvedValue('service-token'),
}));

// F8: the origin guard resolves non-literal hostnames; localhost literals
// never resolve, but pin the mock anyway so no test touches the OS resolver.
jest.mock('../utils/hostname', () => ({
  ...jest.requireActual('../utils/hostname'),
  resolveHostnameAddresses: jest.fn().mockResolvedValue(['93.184.216.34']),
}));

import hauxConnectionRoutes from '../routes/haux-connection';

const TENANT = 'tenant-acme';
const CONNECTION_ID = 'conn_wire';
const REG_TOKEN = 'hauxr_wire-token';
const HOOK_SECRET = 'minted-wire-secret';

/** A recorded request the fake Haux server saw. */
interface RecordedRequest {
  method: string;
  url: string;
  contentType: string | undefined;
  rawBody: string;
}

/** Haux-shaped lifecycle routes on a real Fastify server (v0.13 contract). */
async function startHauxFake(): Promise<{ server: FastifyInstance; origin: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = [];
  const server = fastify();
  server.addHook('preHandler', async (req) => {
    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${REG_TOKEN}`) {
      return reply401(req);
    }
    requests.push({
      method: req.method,
      url: req.url,
      contentType: req.headers['content-type'],
      // Fastify parses a bodyless request to null; record it as empty.
      rawBody: typeof req.body === 'string' ? req.body : req.body == null ? '' : JSON.stringify(req.body),
    });
  });
  // Fastify's JSON parser rejects an empty body under a JSON content-type
  // with FST_ERR_CTP_EMPTY_JSON_BODY before preHandler — the live failure.
  server.post('/v1/connections', async (_req, reply) => {
    void _req;
    return reply.code(201).send({ connectionId: CONNECTION_ID, secret: HOOK_SECRET });
  });
  server.post('/v1/connections/:id/rotate', async (req, reply) => {
    const body = req.body as { graceSeconds?: unknown } | null;
    if (body !== null && body !== undefined && typeof body !== 'object') {
      return reply.code(422).send({ error: 'invalid_body' });
    }
    return reply.code(200).send({
      ok: true,
      connectionId: (req.params as { id: string }).id,
      graceUntil: new Date(Date.now() + 3600_000).toISOString(),
      secret: HOOK_SECRET,
    });
  });
  server.post('/v1/connections/:id/revoke', async (req, reply) => {
    void req;
    return reply.code(200).send({ ok: true, connectionId: (req.params as { id: string }).id, revoked: true });
  });
  await server.listen({ port: 0, host: '127.0.0.1' });
  const address = server.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { server, origin: `http://127.0.0.1:${port}`, requests };
}

/** The 401 shape Haux's lifecycle guard returns (kept out of preHandler). */
function reply401(_req: unknown): never {
  const err = new Error('unauthorized') as Error & { statusCode?: number };
  err.statusCode = 401;
  throw err;
}

/** Minimal artifacts + vault fakes serving the routes the lifecycle routes call. */
async function startInfraFakes(hauxOrigin: string): Promise<{ stop: () => Promise<void>; url: (kind: 'artifacts' | 'vault') => string }> {
  const app = express();
  app.use(express.json());
  const configuredDoc = () => ({
    id: 'haux/connection',
    data: { connectionId: CONNECTION_ID, hookUrl: `${hauxOrigin}/v1/connections/${CONNECTION_ID}/hooks`, hauxOrigin },
  });
  app.get('/api/artifacts/documents/:id', (_req, res) => res.status(200).json(configuredDoc()));
  app.post('/api/artifacts/documents', (_req, res) => res.status(201).json({ id: 'haux/connection' }));
  app.delete('/api/artifacts/documents/:id', (_req, res) => res.status(204).end());
  app.get('/api/vault/secrets/name/:name/decrypt', (_req, res) =>
    res.status(200).json({ plaintext: REG_TOKEN }));
  app.put('/api/vault/secrets/name/:name', (_req, res) => res.status(200).json({ id: 'secret-1' }));
  const server = app.listen(0, '127.0.0.1');
  // express listen() is async: wait for the listening event before reading
  // the ephemeral port, or address() returns null and every fetch fails.
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', (err) => reject(err));
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  return {
    stop: () => new Promise((resolve) => server.close(() => resolve())),
    url: (kind) => (kind === 'artifacts' ? base : base),
  };
}

function appWith(headers: Record<string, string>) {
  const app = express();
  app.use(express.json());
  app.use('/api/tool-executor/haux', (req, _res, next) => {
    Object.entries(headers).forEach(([k, v]) => { req.headers[k] = v; });
    next();
  });
  app.use('/api/tool-executor/haux', hauxConnectionRoutes);
  return app;
}

describe('haux lifecycle wire contract (real Fastify, real fetch)', () => {
  let haux: Awaited<ReturnType<typeof startHauxFake>>;
  let infra: Awaited<ReturnType<typeof startInfraFakes>>;
  let previousArtifactsUrl: string | undefined;
  let previousVaultUrl: string | undefined;

  beforeAll(async () => {
    previousArtifactsUrl = process.env.ARTIFACTS_URL;
    previousVaultUrl = process.env.VAULT_URL;
    haux = await startHauxFake();
    infra = await startInfraFakes(haux.origin);
    process.env.ARTIFACTS_URL = infra.url('artifacts');
    process.env.VAULT_URL = infra.url('vault');
  });

  afterAll(async () => {
    await haux.server.close();
    await infra.stop();
    if (previousArtifactsUrl === undefined) delete process.env.ARTIFACTS_URL; else process.env.ARTIFACTS_URL = previousArtifactsUrl;
    if (previousVaultUrl === undefined) delete process.env.VAULT_URL; else process.env.VAULT_URL = previousVaultUrl;
  });

  beforeEach(() => {
    haux.requests.length = 0;
  });

  it('pins the failure mode: a JSON content-type with an empty body is refused FST_ERR_CTP_EMPTY_JSON_BODY', async () => {
    // The exact shape stage7 used to send — refused by Fastify's parser
    // before any handler, the live failure QA reproduced against real Haux.
    const response = await fetch(`${haux.origin}/v1/connections/${CONNECTION_ID}/rotate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${REG_TOKEN}` },
    });
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { code?: string };
    expect(payload.code).toBe('FST_ERR_CTP_EMPTY_JSON_BODY');
  });

  it('rotate succeeds end-to-end and sends NO content-type header with its bodyless call', async () => {
    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app).post('/api/tool-executor/haux/connection/rotate');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ connectionId: CONNECTION_ID, secret: HOOK_SECRET });
    const rotate = haux.requests.find((r) => r.url.endsWith('/rotate'));
    expect(rotate).toBeTruthy();
    expect(rotate?.contentType).toBeUndefined();
    expect(rotate?.rawBody).toBe('');
  });

  it('remove (revoke) succeeds end-to-end and sends NO content-type header with its bodyless call', async () => {
    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app).delete('/api/tool-executor/haux/connection');

    expect(res.status).toBe(204);
    const revoke = haux.requests.find((r) => r.url.endsWith('/revoke'));
    expect(revoke).toBeTruthy();
    expect(revoke?.contentType).toBeUndefined();
    expect(revoke?.rawBody).toBe('');
  });

  it('register still sends a JSON content-type WITH a body (the control leg)', async () => {
    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app)
      .post('/api/tool-executor/haux/connection')
      .send({ registrationToken: REG_TOKEN, hauxOrigin: haux.origin });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ connectionId: CONNECTION_ID, secret: HOOK_SECRET });
    const register = haux.requests.find((r) => r.url.endsWith('/v1/connections'));
    expect(register).toBeTruthy();
    expect(register?.contentType).toBe('application/json');
    expect(JSON.parse(register?.rawBody ?? '{}')).toMatchObject({ displayName: 'stage7', ingressPreset: 'agent-hooks' });
  });
});
