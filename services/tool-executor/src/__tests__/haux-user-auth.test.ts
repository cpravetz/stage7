import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { errorHandler } from '@stage7/shared';
import hauxConnectionRoutes from '../routes/haux-connection';
import { logoutHauxUser, refreshHauxUserAuth, reportHauxUserAuth } from '../haux/user-auth';
import { writeSkillStoreRecord } from '../services/skillStoreRecords';

const httpMock = jest.fn();
const vaultMock = jest.fn();
jest.mock('@stage7/shared', () => ({
  ...jest.requireActual('@stage7/shared'),
  httpRequest: (...args: unknown[]) => httpMock(...args),
}));
jest.mock('../utils/vaultClient', () => ({
  ...jest.requireActual('../utils/vaultClient'),
  decryptVaultSecret: (...args: unknown[]) => vaultMock(...args),
}));

const tenant = 'tenant-test';
const user = 'user-test';
const origin = 'https://haux.example';
const connection = 'conn_test';
const binding = 'hauxb_initial';
const key = 'hauxc_key';
let directory: string;
let previousDirectory: string | undefined;
let calls: Array<{ path: string; body: Record<string, string>; headers: Record<string, string> }>;
let failState: number;
let fetchSpy: jest.SpyInstance;

function app(): express.Application {
  const instance = express();
  instance.use(express.json());
  instance.use('/api/tool-executor/haux', hauxConnectionRoutes);
  instance.use(errorHandler());
  return instance;
}

function token(tenantId = tenant, userId = user, exp = Math.floor(Date.now() / 1000) + 3600): string {
  return `header.${Buffer.from(JSON.stringify({ type: 'user', tenantId, sub: userId, exp })).toString('base64url')}.signature`;
}

beforeEach(() => {
  previousDirectory = process.env.HAUX_USER_AUTH_DIR;
  directory = mkdtempSync(join(tmpdir(), 'haux-user-auth-'));
  process.env.HAUX_USER_AUTH_DIR = directory;
  calls = [];
  failState = 0;
  fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
    const header = new Headers(init?.headers);
    const encoded = header.get('Authorization')?.split(' ')[1];
    const payload = encoded ? JSON.parse(Buffer.from(encoded.split('.')[1], 'base64url').toString()) : undefined;
    return new Response(JSON.stringify({ success: true, payload }), { status: 200 });
  });
  httpMock.mockReset();
  vaultMock.mockReset();
  vaultMock.mockResolvedValue({ ok: true, plaintext: key });
  httpMock.mockImplementation((url: string, init?: { headers?: Record<string, string>; body?: string }) => {
    if (url.includes('/api/auth/verify')) {
      const encoded = init?.headers?.Authorization?.split(' ')[1];
      const payload = encoded ? JSON.parse(Buffer.from(encoded.split('.')[1], 'base64url').toString()) : undefined;
      return Promise.resolve(new Response(JSON.stringify({ success: true, payload }), { status: 200 }));
    }
    if (url.includes('/api/artifacts/documents/')) {
      return Promise.resolve(new Response(JSON.stringify({ data: { connectionId: connection, hookUrl: `${origin}/hooks`, hauxOrigin: origin } }), { status: 200 }));
    }
    const body = init?.body ? JSON.parse(init.body) as Record<string, string> : {};
    const path = new URL(url).pathname;
    calls.push({ path, body, headers: init?.headers ?? {} });
    if (path.endsWith('/state') && failState) return Promise.resolve(new Response(JSON.stringify({ error: 'refused' }), { status: failState }));
    if (path.endsWith('/state')) return Promise.resolve(new Response(JSON.stringify({ ok: true, duplicate: false, ...body }), { status: 200 }));
    return Promise.resolve(new Response(JSON.stringify({ binding: 'hauxb_renewed', expiresAt: new Date(Date.now() + 30 * 86400000).toISOString() }), { status: 200 }));
  });
});

afterEach(() => {
  fetchSpy.mockRestore();
  if (previousDirectory === undefined) delete process.env.HAUX_USER_AUTH_DIR;
  else process.env.HAUX_USER_AUTH_DIR = previousDirectory;
  rmSync(directory, { recursive: true, force: true });
});

describe('trusted Haux backend user auth', () => {
  it('returns reference options only for a valid connection key and signed-in binding', async () => {
    await reportHauxUserAuth(tenant, user, binding, 'session', Date.now() + 3600000);
    const previous = process.env.SKILL_STORE_DIR;
    process.env.SKILL_STORE_DIR = directory;
    try {
      await writeSkillStoreRecord({ collection: 'assistant', key: 'templates', owner: user, tenantId: tenant, data: [{ id: 'letter', name: 'My letter', type: 'cover-letter' }] });
      const endpoint = `/api/tool-executor/haux/reference-data/career-resume-template-manager?hauxTenant=${tenant}&filter=type%3Dcover-letter`;
      expect((await request(app()).get(endpoint).set('Authorization', 'Bearer wrong').set('x-haux-binding', binding)).status).toBe(401);
      expect((await request(app()).get(endpoint).set('Authorization', `Bearer ${key}`).set('x-haux-binding', 'hauxb_other')).status).toBe(401);
      const response = await request(app()).get(endpoint).set('Authorization', `Bearer ${key}`).set('x-haux-binding', binding);
      expect(response.status).toBe(200);
      expect(response.body.data.options).toEqual([{ value: 'letter', label: 'My letter' }]);
      expect(response.headers['cache-control']).toBe('private, no-store');
    } finally {
      if (previous === undefined) delete process.env.SKILL_STORE_DIR;
      else process.env.SKILL_STORE_DIR = previous;
    }
  });

  it('reports only after a verified user session and sends the connection key, never the user token', async () => {
    const authToken = token();
    const res = await request(app()).post('/api/tool-executor/haux/user-auth/session')
      .set('Authorization', `Bearer ${authToken}`).send({ binding });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      path: `/v1/connections/${connection}/user-auth/state`,
      headers: { Authorization: `Bearer ${key}` },
      body: { binding, state: 'signed-in' },
    });
    expect(calls[0].body.observedAt).toMatch(/Z$/);
    expect(calls[0].body.expiresAt).toMatch(/Z$/);
    expect(JSON.stringify(calls)).not.toContain(authToken);
  });

  it('requires a user token, rejects invalid bindings and isolates a different tenant', async () => {
    expect((await request(app()).post('/api/tool-executor/haux/user-auth/session').send({ binding })).status).toBe(401);
    expect((await request(app()).post('/api/tool-executor/haux/user-auth/session')
      .set('Authorization', `Bearer ${token()}`).send({ binding: 'bad' })).status).toBe(422);
    expect((await request(app()).post('/api/tool-executor/haux/user-auth/session?hauxTenant=other')
      .set('Authorization', `Bearer ${token()}`).send({ binding })).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('reports logout and preserves an expired signed-in report as signed-out, not unknown', async () => {
    const now = Date.now();
    await reportHauxUserAuth(tenant, user, binding, 'session', now + 3600000);
    await refreshHauxUserAuth(now + 3600001);
    expect(calls.map((call) => call.body.state)).toEqual(['signed-in', 'signed-out']);
    expect(calls[1].body.expiresAt).toBeUndefined();
  });

  it('reports a top-level logout for existing bindings without exposing a binding in the browser', async () => {
    await reportHauxUserAuth(tenant, user, binding, 'session', Date.now() + 3600000);
    await logoutHauxUser(tenant, user);
    expect(calls[1].body).toMatchObject({ binding, state: 'signed-out' });
    expect(calls[1].body.expiresAt).toBeUndefined();
  });

  it('refreshes signed-in reports and renews bindings while the frame is closed', async () => {
    const now = Date.now();
    await reportHauxUserAuth(tenant, user, binding, 'session', now + 40 * 86400000);
    await refreshHauxUserAuth(now + 29 * 86400000 + 1000);
    expect(calls.map((call) => call.path.split('/').at(-1))).toEqual(['state', 'renew', 'state']);
    expect(calls[1].body).toEqual({ binding });
    expect(calls[2].body.binding).toBe('hauxb_renewed');
    expect(calls[2].body.observedAt).not.toBe(calls[0].body.observedAt);
    await reportHauxUserAuth(tenant, user, binding, 'session', now + 40 * 86400000);
    expect(calls[3].body.binding).toBe('hauxb_renewed');
  });

  it('makes repeated same-state reports idempotent and surfaces upstream refusal', async () => {
    await reportHauxUserAuth(tenant, user, binding, 'session', Date.now() + 3600000);
    await reportHauxUserAuth(tenant, user, binding, 'session', Date.now() + 3600000);
    expect(calls[0].body).toEqual(calls[1].body);
    failState = 409;
    await expect(reportHauxUserAuth(tenant, user, binding, 'logout', Date.now() + 3600000)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('does not report a binding already associated with another backend user', async () => {
    await reportHauxUserAuth(tenant, user, binding, 'session', Date.now() + 3600000);
    await expect(reportHauxUserAuth(tenant, 'different-user', binding, 'session', Date.now() + 3600000)).rejects.toMatchObject({ statusCode: 403 });
    expect(calls).toHaveLength(1);
  });

  it('offers only the public origin without a browser token', async () => {
    const res = await request(app()).get(`/api/tool-executor/haux/auth-origin?hauxTenant=${tenant}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ origin });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(calls).toHaveLength(0);
  });
});
