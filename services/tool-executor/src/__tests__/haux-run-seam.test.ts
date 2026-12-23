/**
 * Haux run-seam emission suite (OD-53 D4; resolution per-tenant since OD-54 D2).
 *
 * Pins the single emission path's wire contract against the amended hook
 * vocabulary (haux v0.11): one POST per run phase — never two divergent
 * envelopes — every envelope naming its assistant (`actor {id, name?}`),
 * a failed run arriving as `stop {failure: true}` so haux's Failed overlay
 * drives, and an aborted run arriving as `permission_request` with the
 * wait's reason text. The transport is a recording fake; no server runs.
 *
 * Since OD-54 D2 the connection resolves inside the fire-and-forget IIFE
 * (tenant config first, env fallback second), so assertions drain the
 * resolution microtasks first and count hook POSTs by URL — the tenant-config
 * search also rides the fake.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

const httpRequestMock = jest.fn();

jest.mock('@stage7/shared', () => {
  const actual = jest.requireActual('@stage7/shared');
  return { ...actual, httpRequest: (...args: unknown[]) => httpRequestMock(...args) };
});

import {
  ensureConnection,
  emitLifecycle,
  recordHauxPresence,
  type HauxRunContext,
} from '../haux/run-seam';
import type { HauxHookEnvelope } from '../haux/hook-envelope';
import type { Tool } from '../types';

const NOW = new Date('2026-12-23T00:00:00.000Z');

function makeTool(overrides: Partial<Tool> = {}): Tool {
  return {
    id: 'career-search-listings',
    name: 'Search Job Listings',
    description: 'Reads listings the member saved.',
    type: 'native',
    manifest: {},
    confirmBeforeSend: false,
    sideEffectClass: 'read',
    actionLabel: 'Search job listings',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function runContext(overrides: Partial<HauxRunContext> = {}): HauxRunContext {
  return {
    executionId: 'exec_test_1',
    tool: makeTool(),
    input: {},
    assistantId: 'career',
    tenantId: 'tenant-test',
    ...overrides,
  };
}

/** Drain the fire-and-forget resolution + POST microtasks. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

/** The hook POSTs only — the tenant-config search also rides the fake. */
function hookPosts(): Array<[string, { body: string; headers?: Record<string, string> }]> {
  return httpRequestMock.mock.calls.filter(([url]) => String(url).endsWith('/hooks')) as Array<
    [string, { body: string; headers?: Record<string, string> }]
  >;
}

/** The posted body of the nth hook POST, parsed. Calls are 1-based. */
function postedBody(n = 1): HauxHookEnvelope {
  const raw = hookPosts()[n - 1][1].body as string;
  return JSON.parse(raw) as HauxHookEnvelope;
}

const HOOK_URL = 'http://localhost:5173/v1/connections/conn_backend/hooks';

beforeEach(() => {
  httpRequestMock.mockReset();
  httpRequestMock.mockResolvedValue(new Response('{}', { status: 200 }));
  process.env.HAUX_HOOK_URL = HOOK_URL;
  process.env.HAUX_HOOK_SECRET = 'test-connection-key';
});

afterEach(() => {
  delete process.env.HAUX_HOOK_URL;
  delete process.env.HAUX_HOOK_SECRET;
});

describe('emission: one POST per run phase (no double-posts)', () => {
  it.each(['run.started', 'run.completed', 'run.failed', 'run.aborted'] as const)(
    '%s produces exactly one POST with the documented hook',
    async (phase) => {
      recordHauxPresence(phase, runContext(), { status: 'completed' });
      await flush();
      expect(hookPosts()).toHaveLength(1);
      expect(hookPosts()[0][0]).toBe(HOOK_URL);
      expect(postedBody().hook).toBeTruthy();
    },
  );

  it('a run.started carries no tool_input and targets the tool name', async () => {
    recordHauxPresence('run.started', runContext());
    await flush();
    const body = postedBody();
    expect(body.hook).toBe('user_prompt_submit');
    expect(body.tool_name).toBe('Search Job Listings');
    expect(body.tool_target).toBe('Search Job Listings');
    expect(body.tool_input).toBeUndefined();
  });

  it('a run.completed carries the terminal status in tool_input', async () => {
    recordHauxPresence('run.completed', runContext(), { status: 'completed' });
    await flush();
    const body = postedBody();
    expect(body.hook).toBe('post_tool_use');
    expect(body.tool_input).toEqual({ status: 'completed' });
    expect(body.failure).toBeUndefined();
  });
});

describe('emission: failed run drives the Failed overlay', () => {
  it('run.failed maps to stop with failure: true, not a post_tool_use disclosure', async () => {
    recordHauxPresence('run.failed', runContext(), { status: 'failed', error: 'boom' });
    await flush();
    const body = postedBody();
    expect(body.hook).toBe('stop');
    expect(body.failure).toBe(true);
    expect(body.tool_input).toEqual({ status: 'failed', error: 'boom' });
  });
});

describe('emission: aborted run arrives as an observed wait with reason text', () => {
  it('permission_request carries the wait reason in tool_input', async () => {
    recordHauxPresence('run.aborted', runContext(), { status: 'aborted', error: 'missing credentials' });
    await flush();
    const body = postedBody();
    expect(body.hook).toBe('permission_request');
    expect(body.tool_input).toEqual({ status: 'waiting', reason: 'missing credentials' });
  });
});

describe('emission: per-agent actor identity on every envelope', () => {
  it.each(['run.started', 'run.completed', 'run.failed', 'run.aborted'] as const)(
    '%s names its assistant actor',
    async (phase) => {
      recordHauxPresence(phase, runContext());
      await flush();
      const body = postedBody();
      expect(body.actor).toEqual({ id: 'career', name: 'Career & Executive Search Assistant' });
    },
  );

  it('the actor name is the shipped registry manifest name, verbatim', () => {
    const manifest = JSON.parse(
      readFileSync(join(__dirname, '../../src/assistants/career/assistant.json'), 'utf8'),
    ) as { id: string; name: string };
    expect(manifest.name).toBe('Career & Executive Search Assistant');
  });

  it('an assistant with no registry name is never given one — the id carries alone', async () => {
    recordHauxPresence('run.started', runContext({ assistantId: 'no-such-assistant' }));
    await flush();
    const body = postedBody();
    expect(body.actor).toEqual({ id: 'no-such-assistant' });
    expect(body.actor?.name).toBeUndefined();
  });

  it('a run without an assistant id omits the actor entirely — haux stamps connection-derived identity', async () => {
    recordHauxPresence('run.started', runContext({ assistantId: undefined }));
    await flush();
    const body = postedBody();
    expect('actor' in body).toBe(false);
  });

  it('every envelope carries an RFC3339 occurredAt', async () => {
    recordHauxPresence('run.completed', runContext());
    await flush();
    const occurredAt = postedBody().occurredAt;
    expect(new Date(occurredAt).toISOString()).toBe(occurredAt);
  });
});

describe('emission: transport discipline', () => {
  it('no HAUX_HOOK_URL configured → no hook POST and nothing throws (the disabled contract)', async () => {
    delete process.env.HAUX_HOOK_URL;
    expect(() => recordHauxPresence('run.started', runContext())).not.toThrow();
    await flush();
    expect(hookPosts()).toHaveLength(0);
  });

  it('the credential rides as a Bearer authorization header, never in the body', async () => {
    recordHauxPresence('run.started', runContext());
    await flush();
    const headers = hookPosts()[0][1].headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-connection-key');
    expect(JSON.stringify(hookPosts()[0][1].body)).not.toContain('test-connection-key');
  });

  it('a rejected push is swallowed with a warn, never propagated to the run', async () => {
    httpRequestMock.mockRejectedValue(new Error('connection refused'));
    expect(() => recordHauxPresence('run.started', runContext())).not.toThrow();
    await flush();
  });
});

describe('emission: the retired paths stay retired', () => {
  it('emitLifecycle fails loudly — recordHauxPresence is the only path', () => {
    expect(() => emitLifecycle()).toThrow(/only Haux emission path/);
  });

  it('ensureConnection fails loudly — one operator-configured connection', () => {
    expect(() => ensureConnection()).toThrow(/one operator-configured connection/);
  });
});

