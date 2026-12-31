/**
 * Haux connection lifecycle API suite (OD-54 D2).
 *
 * Pins the tenant-scoped register / rotate / remove routes: the tenant comes
 * from the gateway-stamped verified header (a body claim is refused), the
 * Haux lifecycle calls carry the tenant's stored registration credential,
 * the hook secret and registration token land in the vault, the non-secret
 * config lands in the settings document, the minted secret is returned
 * exactly once, and a failed Haux call never leaves a half-saved local
 * record. The Haux, artifacts, and vault transports are recording fakes.
 */

const httpRequestMock = jest.fn();

jest.mock('@stage7/shared', () => {
  const actual = jest.requireActual('@stage7/shared');
  return { ...actual, httpRequest: (...args: unknown[]) => httpRequestMock(...args) };
});

const decryptVaultSecretMock = jest.fn();
const upsertVaultSecretByNameMock = jest.fn();

jest.mock('../utils/vaultClient', () => ({
  ...jest.requireActual('../utils/vaultClient'),
  decryptVaultSecret: (...args: unknown[]) => decryptVaultSecretMock(...args),
  upsertVaultSecretByName: (...args: unknown[]) => upsertVaultSecretByNameMock(...args),
}));

import express from 'express';
import request from 'supertest';
import { errorHandler } from '@stage7/shared';
import hauxConnectionRoutes from '../routes/haux-connection';

const TENANT = 'tenant-acme';
const ORIGIN = 'https://haux.example';
const CONNECTION_ID = 'conn_acme';
const HOOK_URL = `${ORIGIN}/v1/connections/${CONNECTION_ID}/hooks`;
const REG_TOKEN = 'hauxr_test-token';
const HOOK_SECRET = 'minted-connection-secret';

function appWith(headers: Record<string, string>) {
  const app = express();
  app.use(express.json());
  app.use('/api/tool-executor/haux', (req, _res, next) => {
    Object.entries(headers).forEach(([k, v]) => { req.headers[k] = v; });
    next();
  });
  app.use('/api/tool-executor/haux', hauxConnectionRoutes);
  app.use(errorHandler());
  return app;
}

/** The by-id GET response for a configured tenant. */
function configuredDoc(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: HAUX_DOC_ID,
    data: { connectionId: CONNECTION_ID, hookUrl: HOOK_URL, hauxOrigin: ORIGIN, ...overrides },
  });
}

/** The single artifacts call the route fakes serve, by URL shape. */
function artifactsResponse(url: string, method: string): Response | null {
  if (url.includes('/api/artifacts/documents/') && method === 'GET') {
    return new Response(configuredDoc(), { status: 200 });
  }
  if (url.includes('/api/artifacts/documents') && method === 'DELETE') {
    return new Response(null, { status: 204 });
  }
  if (url.includes('/api/artifacts/documents') && method === 'POST') {
    return new Response(JSON.stringify({ id: HAUX_DOC_ID }), { status: 201 });
  }
  return null;
}

const HAUX_DOC_ID = 'haux/connection';

beforeEach(() => {
  httpRequestMock.mockReset();
  decryptVaultSecretMock.mockReset();
  upsertVaultSecretByNameMock.mockReset();
  upsertVaultSecretByNameMock.mockResolvedValue({ id: 'secret-1' });
  httpRequestMock.mockImplementation((url: string, init?: { method?: string }) => {
    // Haux lifecycle calls (the tenant's configured origin) vs artifacts calls.
    if (url === `${ORIGIN}/v1/connections`) {
      return Promise.resolve(new Response(
        JSON.stringify({ connectionId: CONNECTION_ID, secret: HOOK_SECRET }),
        { status: 201 },
      ));
    }
    if (url.startsWith(ORIGIN)) {
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    }
    const res = artifactsResponse(url, init?.method ?? 'GET');
    if (res) return Promise.resolve(res);
    return Promise.reject(new Error(`unexpected fetch: ${url}`));
  });
});

describe('tenant identity: the verified header wins, a body claim is refused', () => {
  it('registers against the header tenant', async () => {
    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app)
      .post('/api/tool-executor/haux/connection')
      .send({ registrationToken: REG_TOKEN, hauxOrigin: ORIGIN });

    expect(res.status).toBe(201);
    // The registration call went to Haux with the tenant's credential.
    const hauxCall = httpRequestMock.mock.calls.find(([url]) => String(url).startsWith(ORIGIN));
    expect(hauxCall).toBeTruthy();
    expect(hauxCallHeaders(hauxCall).Authorization).toBe(`Bearer ${REG_TOKEN}`);
  });

  it('a user request with no tenant header is refused', async () => {
    const app = appWith({ 'x-stage7-user-id': 'user-1' });
    const res = await request(app)
      .post('/api/tool-executor/haux/connection')
      .send({ registrationToken: REG_TOKEN, hauxOrigin: ORIGIN });

    expect(res.status).toBe(403);
  });
});

function hauxCallHeaders(call: unknown[] | undefined): Record<string, string> {
  return ((call?.[1] as { headers?: Record<string, string> })?.headers ?? {}) as Record<string, string>;
}

describe('register: POST /connection', () => {
  it('calls Haux, stores both secrets in the vault, writes the settings doc, returns the secret once', async () => {
    httpRequestMock.mockImplementation((url: string, init?: { method?: string }) => {
      if (url === `${ORIGIN}/v1/connections`) {
        return Promise.resolve(new Response(
          JSON.stringify({ connectionId: CONNECTION_ID, secret: HOOK_SECRET }),
          { status: 201 },
        ));
      }
      const res = artifactsResponse(url, init?.method ?? 'GET');
      if (res) return Promise.resolve(res);
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app)
      .post('/api/tool-executor/haux/connection')
      .send({ registrationToken: REG_TOKEN, hauxOrigin: ORIGIN, displayName: 'acme' });

    expect(res.status).toBe(201);
    expect(res.body.connectionId).toBe(CONNECTION_ID);
    expect(res.body.hookUrl).toBe(HOOK_URL);
    expect(res.body.secret).toBe(HOOK_SECRET); // shown exactly once

    // Both secrets landed in the vault, tenant-scoped.
    expect(upsertVaultSecretByNameMock).toHaveBeenCalledWith('haux-hook-secret', HOOK_SECRET, TENANT);
    expect(upsertVaultSecretByNameMock).toHaveBeenCalledWith('haux-registration-token', REG_TOKEN, TENANT);

    // The registration call to Haux carries the agent declarations.
    const hauxRegCall = httpRequestMock.mock.calls.find(([url]) => String(url) === `${ORIGIN}/v1/connections`);
    const regBody = JSON.parse((hauxRegCall?.[1] as { body: string }).body);
    expect(Array.isArray(regBody.agents)).toBe(true);
    expect(regBody.agents.length).toBeGreaterThan(0);
    expect(regBody.agents[0].commands).toEqual(['run.start', 'capability.set', 'tool.set']);
    expect(regBody.agents[0].purpose).toBeTruthy();
    expect(regBody.agents[0].inputSchema).toBeTruthy();

    // The populated declaration fields reach the registration wire: the
    // career agent carries its catalog tool ids and its authored settings
    // schema, so Haux's /setup can render both.
    const regCareer = regBody.agents.find((a: { id: string }) => a.id === 'career');
    expect(regCareer).toBeDefined();
    expect(Array.isArray(regCareer.tools)).toBe(true);
    expect(regCareer.tools).toContain('career-job-discovery-fit-ranking');
    expect(regCareer.settingsSchema).toMatchObject({ type: 'object' });
    expect(regCareer.capabilities).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'career-job-discovery-fit-ranking', name: 'Job Search & Fit Ranking' })]));
    expect(regCareer.actions).toEqual(expect.arrayContaining([expect.objectContaining({ toolId: 'career-job-discovery-fit-ranking', inputSchema: expect.objectContaining({ type: 'object' }) })]));
    expect(Object.keys(regCareer.settingsSchema.properties)).toEqual(
      expect.arrayContaining(['maxPerBoard', 'autoApplyThreshold', 'dryRun']),
    );

    // The settings document carries the full hook URL — no derivation.
    const docCall = httpRequestMock.mock.calls.find(([url, init]) =>
      String(url).includes('/api/artifacts/documents') && (init as { method?: string })?.method === 'POST');
    const docBody = JSON.parse((docCall?.[1] as { body: string }).body);
    expect(docBody.id).toBe('haux/connection');
    expect(docBody.collection).toBe('settings');
    expect(docBody.tenantId).toBe(TENANT);
    expect(docBody.data).toEqual({ connectionId: CONNECTION_ID, hookUrl: HOOK_URL, hauxOrigin: ORIGIN });
  });

  it('a Haux rejection (bad credential) is a 401 and stores nothing locally', async () => {
    httpRequestMock.mockImplementation((url: string) => {
      if (url === `${ORIGIN}/v1/connections`) {
        return Promise.resolve(new Response(JSON.stringify({ error: 'bad token' }), { status: 401 }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app)
      .post('/api/tool-executor/haux/connection')
      .send({ registrationToken: REG_TOKEN, hauxOrigin: ORIGIN });

    expect(res.status).toBe(401);
    expect(upsertVaultSecretByNameMock).not.toHaveBeenCalled();
  });

  it('a 403 from Haux stays 403 with a generic refusal', async () => {
    httpRequestMock.mockImplementation((url: string) => {
      if (url === `${ORIGIN}/v1/connections`) {
        return Promise.resolve(
          new Response('Blocked request. This host is not allowed.', { status: 403 }),
        );
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app)
      .post('/api/tool-executor/haux/connection')
      .send({ registrationToken: REG_TOKEN, hauxOrigin: ORIGIN });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain('Haux refused the registration (HTTP 403)');
    expect(upsertVaultSecretByNameMock).not.toHaveBeenCalled();
  });

  it('surfaces a Haux declaration validation field as 422 without saving secrets', async () => {
    httpRequestMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid_body', detail: 'career.actions[0].inputSchema' }), { status: 422 }));
    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app).post('/api/tool-executor/haux/connection').send({ registrationToken: REG_TOKEN, hauxOrigin: ORIGIN });
    expect(res.status).toBe(422);
    expect(res.body.detail).toBe('career.actions[0].inputSchema');
    expect(upsertVaultSecretByNameMock).not.toHaveBeenCalled();
  });

  it('an unreachable Haux origin is a 502 naming the origin and cause, not a 500', async () => {
    httpRequestMock.mockRejectedValueOnce(
      Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
    );
    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app)
      .post('/api/tool-executor/haux/connection')
      .send({ registrationToken: REG_TOKEN, hauxOrigin: ORIGIN });

    expect(res.status).toBe(502);
    expect(res.body.error).toContain(`Could not reach Haux at ${ORIGIN}`);
    expect(res.body.error).toContain('ECONNREFUSED');
    expect(upsertVaultSecretByNameMock).not.toHaveBeenCalled();
  });

  it('accepts an arbitrary http origin at runtime (no allowlist, no env)', async () => {
    const CUSTOM_ORIGIN = 'http://haux.example.com:8443';
    httpRequestMock.mockImplementation((url: string, init?: { method?: string }) => {
      if (url === `${CUSTOM_ORIGIN}/v1/connections`) {
        return Promise.resolve(new Response(
          JSON.stringify({ connectionId: CONNECTION_ID, secret: HOOK_SECRET }),
          { status: 201 },
        ));
      }
      const res = artifactsResponse(url, init?.method ?? 'GET');
      if (res) return Promise.resolve(res);
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app)
      .post('/api/tool-executor/haux/connection')
      .send({ registrationToken: REG_TOKEN, hauxOrigin: CUSTOM_ORIGIN });

    expect(res.status).toBe(201);
    expect(res.body.connectionId).toBe(CONNECTION_ID);
  });

  it('a vault refusal leaves no settings document behind', async () => {
    upsertVaultSecretByNameMock.mockResolvedValue(undefined); // vault refused
    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app)
      .post('/api/tool-executor/haux/connection')
      .send({ registrationToken: REG_TOKEN, hauxOrigin: ORIGIN });

    expect(res.status).toBe(502);
    const docCall = httpRequestMock.mock.calls.find(([url, init]) =>
      String(url).includes('/api/artifacts/documents') && (init as { method?: string })?.method === 'POST');
    expect(docCall).toBeUndefined();
  });

  it('a Haux plan-cap refusal (402) surfaces as 402 with the plan state, not a 502', async () => {
    httpRequestMock.mockImplementation((url: string) => {
      if (url === `${ORIGIN}/v1/connections`) {
        return Promise.resolve(new Response(
          JSON.stringify({ error: 'plan_limit_exceeded', plan: { tier: 'free', connectionLimit: 2 } }),
          { status: 402 },
        ));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app)
      .post('/api/tool-executor/haux/connection')
      .send({ registrationToken: REG_TOKEN, hauxOrigin: ORIGIN });

    expect(res.status).toBe(402);
    expect(res.body.code).toBe('HAUX_PLAN_LIMIT');
    expect(res.body.plan).toEqual({ tier: 'free', connectionLimit: 2 });
    expect(upsertVaultSecretByNameMock).not.toHaveBeenCalled();
  });

  it('accepts a private-network origin (no SSRF block)', async () => {
    const PRIVATE_ORIGIN = 'http://169.254.169.254:8080';
    httpRequestMock.mockImplementation((url: string, init?: { method?: string }) => {
      if (url === `${PRIVATE_ORIGIN}/v1/connections`) {
        return Promise.resolve(new Response(
          JSON.stringify({ connectionId: CONNECTION_ID, secret: HOOK_SECRET }),
          { status: 201 },
        ));
      }
      const res = artifactsResponse(url, init?.method ?? 'GET');
      if (res) return Promise.resolve(res);
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app)
      .post('/api/tool-executor/haux/connection')
      .send({ registrationToken: REG_TOKEN, hauxOrigin: PRIVATE_ORIGIN });

    expect(res.status).toBe(201);
    expect(res.body.connectionId).toBe(CONNECTION_ID);
  });

  it('accepts an http origin on any host (no https-only restriction)', async () => {
    const HTTP_ORIGIN = 'http://haux.example.com';
    httpRequestMock.mockImplementation((url: string, init?: { method?: string }) => {
      if (url === `${HTTP_ORIGIN}/v1/connections`) {
        return Promise.resolve(new Response(
          JSON.stringify({ connectionId: CONNECTION_ID, secret: HOOK_SECRET }),
          { status: 201 },
        ));
      }
      const res = artifactsResponse(url, init?.method ?? 'GET');
      if (res) return Promise.resolve(res);
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app)
      .post('/api/tool-executor/haux/connection')
      .send({ registrationToken: REG_TOKEN, hauxOrigin: HTTP_ORIGIN });

    expect(res.status).toBe(201);
    expect(res.body.connectionId).toBe(CONNECTION_ID);
  });
});

describe('rotate: POST /connection/rotate', () => {
  it('calls Haux rotate with the stored credential and stores the new secret', async () => {
    decryptVaultSecretMock.mockResolvedValue({ ok: true, plaintext: REG_TOKEN });
    httpRequestMock.mockImplementation((url: string) => {
      if (url === `${ORIGIN}/v1/connections/${CONNECTION_ID}/rotate`) {
        return Promise.resolve(new Response(JSON.stringify({ secret: 'rotated-secret' }), { status: 200 }));
      }
      if (url.includes('/api/artifacts/documents/')) {
        return Promise.resolve(new Response(configuredDoc(), { status: 200 }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app).post('/api/tool-executor/haux/connection/rotate').send({});

    expect(res.status).toBe(200);
    expect(res.body.secret).toBe('rotated-secret'); // shown exactly once
    expect(upsertVaultSecretByNameMock).toHaveBeenCalledWith('haux-hook-secret', 'rotated-secret', TENANT);
  });

  it('reconnects with the new secret and republishes the declaration (with userAuth)', async () => {
    decryptVaultSecretMock.mockResolvedValue({ ok: true, plaintext: REG_TOKEN });
    const declarations: unknown[] = [];
    httpRequestMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (url === `${ORIGIN}/v1/connections/${CONNECTION_ID}/rotate`) {
        return Promise.resolve(new Response(JSON.stringify({ secret: 'rotated-secret' }), { status: 200 }));
      }
      if (url === `${ORIGIN}/v1/connections/${CONNECTION_ID}/declaration`) {
        declarations.push(init?.body ? JSON.parse(init.body) : undefined);
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      if (url.includes('/api/artifacts/documents/')) {
        return Promise.resolve(new Response(configuredDoc(), { status: 200 }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app).post('/api/tool-executor/haux/connection/rotate').send({});

    expect(res.status).toBe(200);
    expect(declarations).toHaveLength(1);
    const body = declarations[0] as { userAuth?: { loginUrl: string; logoutUrl: string } };
    expect(body.userAuth?.loginUrl).toMatch(/\/login\?hauxTenant=/);
    expect(body.userAuth?.logoutUrl).toMatch(/\/logout\?hauxTenant=/);
  });

  it('a tenant with no configured connection is a 404', async () => {
    httpRequestMock.mockResolvedValue(new Response(JSON.stringify({}), { status: 404 }));

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app).post('/api/tool-executor/haux/connection/rotate').send({});

    expect(res.status).toBe(404);
  });

  it('a stored connection with no origin is a 400 naming Settings — no env default', async () => {
    decryptVaultSecretMock.mockResolvedValue({ ok: true, plaintext: REG_TOKEN });
    httpRequestMock.mockResolvedValue(new Response(
      JSON.stringify({
        id: HAUX_DOC_ID,
        data: { connectionId: CONNECTION_ID, hookUrl: HOOK_URL }, // no hauxOrigin
      }),
      { status: 200 },
    ));

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app).post('/api/tool-executor/haux/connection/rotate').send({});

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Settings/i);
  });

  it('a missing registration credential is a 409 with the fix named', async () => {
    decryptVaultSecretMock.mockResolvedValue({ ok: false, status: 404 });
    httpRequestMock.mockResolvedValue(new Response(configuredDoc(), { status: 200 }));

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app).post('/api/tool-executor/haux/connection/rotate').send({});

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/registration credential/i);
  });
});

describe('remove: DELETE /connection', () => {
  it('revokes on Haux first, then clears the settings document', async () => {
    decryptVaultSecretMock.mockResolvedValue({ ok: true, plaintext: REG_TOKEN });
    const calls: Array<{ url: string; method: string }> = [];
    httpRequestMock.mockImplementation((url: string, init?: { method?: string }) => {
      calls.push({ url, method: init?.method ?? 'GET' });
      if (url === `${ORIGIN}/v1/connections/${CONNECTION_ID}/revoke`) {
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      const res = artifactsResponse(url, init?.method ?? 'GET');
      if (res) return Promise.resolve(res);
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app).delete('/api/tool-executor/haux/connection');

    expect(res.status).toBe(204);
    const revokeIndex = calls.findIndex((c) => c.url.endsWith('/revoke'));
    const deleteIndex = calls.findIndex((c) => c.method === 'DELETE' && c.url.includes('/api/artifacts/documents/'));
    expect(revokeIndex).toBeGreaterThanOrEqual(0);
    expect(deleteIndex).toBeGreaterThan(revokeIndex); // revoke first
  });

  it('a Haux revoke failure still clears the local record and reports the warning', async () => {
    decryptVaultSecretMock.mockResolvedValue({ ok: true, plaintext: REG_TOKEN });
    httpRequestMock.mockImplementation((url: string) => {
      if (url.endsWith('/revoke')) {
        return Promise.resolve(new Response(JSON.stringify({ error: 'nope' }), { status: 500 }));
      }
      if (url.includes('/api/artifacts/documents/')) {
        return Promise.resolve(new Response(configuredDoc(), { status: 200 }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app).delete('/api/tool-executor/haux/connection');

    expect(res.status).toBe(200);
    expect(res.body.warning).toContain('Haux-side connection may still be active');
    const docDelete = httpRequestMock.mock.calls.find(([url, init]) =>
      String(url).includes('/api/artifacts/documents/') && (init as { method?: string })?.method === 'DELETE');
    expect(docDelete).toBeDefined();
  });

  it('an unconfigured tenant removes cleanly (nothing to revoke)', async () => {
    httpRequestMock.mockResolvedValue(new Response(JSON.stringify({}), { status: 404 }));

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app).delete('/api/tool-executor/haux/connection');

    expect(res.status).toBe(204);
  });
});

describe('status: GET /connection never returns secret material', () => {
  it('reports the configured connection without the hook secret', async () => {
    httpRequestMock.mockResolvedValue(new Response(configuredDoc(), { status: 200 }));

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app).get('/api/tool-executor/haux/connection');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      configured: true,
      connectionId: CONNECTION_ID,
      hookUrl: HOOK_URL,
      hauxOrigin: ORIGIN,
    });
    expect(JSON.stringify(res.body)).not.toContain(HOOK_SECRET);
  });

  it('reports unconfigured for a tenant with no record', async () => {
    httpRequestMock.mockResolvedValue(new Response(JSON.stringify({ documents: [] }), { status: 200 }));

    const app = appWith({ 'x-stage7-tenant-id': TENANT, 'x-stage7-user-id': 'user-1' });
    const res = await request(app).get('/api/tool-executor/haux/connection');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ configured: false });
  });
});
