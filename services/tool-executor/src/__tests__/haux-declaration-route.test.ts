/**
 * The Haux declaration routes publish the full BackendDeclaration, including
 * the backend-owned userAuth pages, over the connection key. Registration
 * carries the agent list and auth pages; the declaration endpoint carries the
 * complete declaration (coverage, connectionCommands, userAuth).
 */

const httpRequestMock = jest.fn();
const startHauxChannelMock = jest.fn();

jest.mock('../haux/adapter', () => ({
  ...jest.requireActual('../haux/adapter'),
  startHauxChannel: (...args: unknown[]) => startHauxChannelMock(...args),
}));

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
const HOOK_SECRET = 'minted-connection-secret';
const REG_TOKEN = 'hauxr_test-token';

function appWith() {
  const app = express();
  app.use(express.json());
  app.use('/api/tool-executor/haux', (req, _res, next) => {
    req.headers['x-stage7-tenant-id'] = TENANT;
    req.headers['x-stage7-user-id'] = 'user-1';
    next();
  });
  app.use('/api/tool-executor/haux', hauxConnectionRoutes);
  app.use(errorHandler());
  return app;
}

function configuredDoc(): string {
  return JSON.stringify({
    id: 'haux/connection',
    data: {
      connectionId: CONNECTION_ID,
      hookUrl: `${ORIGIN}/v1/connections/${CONNECTION_ID}/hooks`,
      hauxOrigin: ORIGIN,
    },
  });
}

type Call = { url: string; method: string; body: unknown };

function calls(): Call[] {
  return httpRequestMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    method: (init as { method?: string } | undefined)?.method ?? 'GET',
    body: (init as { body?: string } | undefined)?.body
      ? JSON.parse((init as { body: string }).body)
      : undefined,
  }));
}

function hauxCall(method: string, suffix: string): Call | undefined {
  return calls().find((call) => call.method === method && call.url.endsWith(suffix));
}

beforeEach(() => {
  httpRequestMock.mockReset();
  decryptVaultSecretMock.mockReset();
  upsertVaultSecretByNameMock.mockReset();
  upsertVaultSecretByNameMock.mockResolvedValue({ id: 'secret-1' });
  decryptVaultSecretMock.mockResolvedValue({ ok: true, plaintext: HOOK_SECRET });
});

describe('registration publishes the backend-owned auth pages', () => {
  it('registers with userAuth and then posts the full declaration', async () => {
    httpRequestMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      if (url === `${ORIGIN}/v1/connections` && method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ connectionId: CONNECTION_ID, secret: HOOK_SECRET }), { status: 201 }));
      }
      if (url === `${ORIGIN}/v1/connections/${CONNECTION_ID}/declaration` && method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      if (url.includes('/api/artifacts/documents') && method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ id: 'haux/connection' }), { status: 201 }));
      }
      if (url.includes('/api/artifacts/documents/') && method === 'GET') {
        return Promise.resolve(new Response(configuredDoc(), { status: 200 }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const res = await request(appWith())
      .post('/api/tool-executor/haux/connection')
      .send({ registrationToken: REG_TOKEN, hauxOrigin: ORIGIN, displayName: 'stage7' });

    expect(res.status).toBe(201);

    const registration = hauxCall('POST', '/v1/connections');
    expect(registration).toBeTruthy();
    const registrationBody = registration!.body as Record<string, unknown>;
    expect(Array.isArray(registrationBody.agents)).toBe(true);
    expect((registrationBody.agents as unknown[]).length).toBeGreaterThan(0);
    expect(registrationBody.userAuth).toEqual({
      loginUrl: expect.stringMatching(/\/login\?hauxTenant=/),
      logoutUrl: expect.stringMatching(/\/logout\?hauxTenant=/),
    });
    expect(new URL((registrationBody.userAuth as { loginUrl: string }).loginUrl).origin)
      .toBe(new URL((registrationBody.userAuth as { logoutUrl: string }).logoutUrl).origin);

    const declaration = hauxCall('POST', `/v1/connections/${CONNECTION_ID}/declaration`);
    expect(declaration).toBeTruthy();
    const declarationBody = declaration!.body as Record<string, unknown>;
    expect(declarationBody.userAuth).toEqual(registrationBody.userAuth);
    expect(declarationBody.coverage).toBe('partial');
    expect(declarationBody.connectionCommands).toEqual(['run.start']);
    expect(declarationBody.agents).toEqual(registrationBody.agents);
  });
});

describe('declaration updates use the full declaration endpoint', () => {
  it('PUT /connection/agents posts the declaration with userAuth to /declaration', async () => {
    httpRequestMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      if (url === `${ORIGIN}/v1/connections/${CONNECTION_ID}/declaration` && method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      if (url.includes('/api/artifacts/documents/') && method === 'GET') {
        return Promise.resolve(new Response(configuredDoc(), { status: 200 }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const res = await request(appWith())
      .put('/api/tool-executor/haux/connection/agents')
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, connectionId: CONNECTION_ID });

    const declaration = hauxCall('POST', `/v1/connections/${CONNECTION_ID}/declaration`);
    expect(declaration).toBeTruthy();
    expect(declaration!.url).toBe(`${ORIGIN}/v1/connections/${CONNECTION_ID}/declaration`);
    // The adapter-surface PUT /agents does not accept userAuth; updates must
    // go through the declaration endpoint.
    expect(hauxCall('PUT', `/v1/connections/${CONNECTION_ID}/agents`)).toBeUndefined();
    const body = declaration!.body as Record<string, unknown>;
    expect(body.userAuth).toEqual({
      loginUrl: expect.stringMatching(/\/login\?hauxTenant=/),
      logoutUrl: expect.stringMatching(/\/logout\?hauxTenant=/),
    });
    expect(body.coverage).toBe('partial');
    expect(body.connectionCommands).toEqual(['run.start']);
    expect((body.agents as unknown[]).length).toBeGreaterThan(0);
  });

  it('POST /connection/declaration publishes the same full declaration', async () => {
    httpRequestMock.mockImplementation((url: string, init?: { method?: string }) => {
      const method = init?.method ?? 'GET';
      if (url === `${ORIGIN}/v1/connections/${CONNECTION_ID}/declaration` && method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      if (url.includes('/api/artifacts/documents/') && method === 'GET') {
        return Promise.resolve(new Response(configuredDoc(), { status: 200 }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const res = await request(appWith())
      .post('/api/tool-executor/haux/connection/declaration')
      .send({});

    expect(res.status).toBe(200);
    expect(hauxCall('POST', `/v1/connections/${CONNECTION_ID}/declaration`)).toBeTruthy();
    const declaration = hauxCall('POST', `/v1/connections/${CONNECTION_ID}/declaration`)!.body as {
      agents: Array<{ id: string; actions: Array<{ id: string; inputSchema: { properties: Record<string, { title: string }> } }> }>;
    };
    const action = declaration.agents.find((agent) => agent.id === 'career')!.actions.find((entry) => entry.id === 'career-job-discovery-fit-ranking')!;
    expect(action.inputSchema.properties.companies.title).toBe('Companies');
    expect(action.inputSchema.properties.locations.title).toBe('Locations');
    expect(action.inputSchema.properties.minSalary.title).toBe('Minimum salary');
  });
});