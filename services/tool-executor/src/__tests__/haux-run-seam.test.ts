/**
 * Haux run-seam emission suite (OD-53 D4).
 *
 * Pins the single emission path's wire contract against the amended hook
 * vocabulary (haux v0.11): one POST per run phase — never two divergent
 * envelopes — every envelope naming its assistant (`actor {id, name?}`),
 * a failed run arriving as `stop {failure: true}` so haux's Failed overlay
 * drives, and an aborted run arriving as `permission_request` with the
 * wait's reason text. The transport is a recording fake; no server runs.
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

/** The posted body of the nth call, parsed. Calls are 1-based. */
function postedBody(n = 1): HauxHookEnvelope {
  const raw = httpRequestMock.mock.calls[n - 1][1].body as string;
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
    (phase) => {
      recordHauxPresence(phase, runContext(), { status: 'completed' });
      expect(httpRequestMock).toHaveBeenCalledTimes(1);
      expect(httpRequestMock.mock.calls[0][0]).toBe(HOOK_URL);
      expect(postedBody().hook).toBeTruthy();
    },
  );

  it('a run.started carries no tool_input and targets the tool name', () => {
    recordHauxPresence('run.started', runContext());
    const body = postedBody();
    expect(body.hook).toBe('user_prompt_submit');
    expect(body.tool_name).toBe('Search Job Listings');
    expect(body.tool_target).toBe('Search Job Listings');
    expect(body.tool_input).toBeUndefined();
  });

  it('a run.completed carries the terminal status in tool_input', () => {
    recordHauxPresence('run.completed', runContext(), { status: 'completed' });
    const body = postedBody();
    expect(body.hook).toBe('post_tool_use');
    expect(body.tool_input).toEqual({ status: 'completed' });
    expect(body.failure).toBeUndefined();
  });
});

describe('emission: failed run drives the Failed overlay', () => {
  it('run.failed maps to stop with failure: true, not a post_tool_use disclosure', () => {
    recordHauxPresence('run.failed', runContext(), { status: 'failed', error: 'boom' });
    const body = postedBody();
    expect(body.hook).toBe('stop');
    expect(body.failure).toBe(true);
    expect(body.tool_input).toEqual({ status: 'failed', error: 'boom' });
  });
});

describe('emission: aborted run arrives as an observed wait with reason text', () => {
  it('permission_request carries the wait reason in tool_input', () => {
    recordHauxPresence('run.aborted', runContext(), { status: 'aborted', error: 'missing credentials' });
    const body = postedBody();
    expect(body.hook).toBe('permission_request');
    expect(body.tool_input).toEqual({ status: 'waiting', reason: 'missing credentials' });
  });
});

describe('emission: per-agent actor identity on every envelope', () => {
  it.each(['run.started', 'run.completed', 'run.failed', 'run.aborted'] as const)(
    '%s names its assistant actor',
    (phase) => {
      recordHauxPresence(phase, runContext());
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

  it('an assistant with no registry name is never given one — the id carries alone', () => {
    recordHauxPresence('run.started', runContext({ assistantId: 'no-such-assistant' }));
    const body = postedBody();
    expect(body.actor).toEqual({ id: 'no-such-assistant' });
    expect(body.actor?.name).toBeUndefined();
  });

  it('a run without an assistant id omits the actor entirely — haux stamps connection-derived identity', () => {
    recordHauxPresence('run.started', runContext({ assistantId: undefined }));
    const body = postedBody();
    expect('actor' in body).toBe(false);
  });

  it('every envelope carries an RFC3339 occurredAt', () => {
    recordHauxPresence('run.completed', runContext());
    const occurredAt = postedBody().occurredAt;
    expect(new Date(occurredAt).toISOString()).toBe(occurredAt);
  });
});

describe('emission: transport discipline', () => {
  it('no HAUX_HOOK_URL configured → nothing is posted and nothing throws', () => {
    delete process.env.HAUX_HOOK_URL;
    expect(() => recordHauxPresence('run.started', runContext())).not.toThrow();
    expect(httpRequestMock).not.toHaveBeenCalled();
  });

  it('the credential rides as a Bearer authorization header, never in the body', async () => {
    recordHauxPresence('run.started', runContext());
    const headers = httpRequestMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-connection-key');
    expect(JSON.stringify(httpRequestMock.mock.calls[0][1].body)).not.toContain('test-connection-key');
    await Promise.resolve();
  });

  it('a rejected push is swallowed with a warn, never propagated to the run', async () => {
    httpRequestMock.mockRejectedValue(new Error('connection refused'));
    expect(() => recordHauxPresence('run.started', runContext())).not.toThrow();
    await Promise.resolve();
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
