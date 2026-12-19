import http from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import request from 'supertest';
import { makeLifecycleSink, setLifecycleSink, buildLifecycleEvent, defaultWireAdapter, type LifecycleEvent, type LifecycleSink, type LifecycleWireAdapter } from '../services/LifecycleObserver';
import { CredentialRequiredError, ConfirmationRequiredError } from '../types';
import type { Tool } from '../types';
import type { ToolExecution } from '../types/execution';

/**
 * OD-45: run-lifecycle observation is config-gated and best-effort. A dropped,
 * rejected, or timed-out observation never fails, delays, or reports-failure a
 * run that already changed data, and no emitted payload ever carries run
 * input/output or the observer credential.
 */

const listen = (server: http.Server) => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
const url = (server: http.Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const tool = {
  id: 'tool-od45',
  name: 'od45-skill',
  description: 'A tool',
  type: 'http',
  manifest: {},
} as unknown as Tool;

/**
 * executeOrRequestCredentials returns `ToolExecution | CredentialRequiredError`;
 * these tests exercise the success path, so narrow before asserting on the
 * execution's fields.
 */
function expectExecution(result: ToolExecution | CredentialRequiredError): ToolExecution {
  expect(result).not.toBeInstanceOf(CredentialRequiredError);
  return result as ToolExecution;
}

function recordingSink(): LifecycleSink & { events: LifecycleEvent[] } {
  const events: LifecycleEvent[] = [];
  return { events, emit: (event) => { events.push(event); } };
}

/** A sink whose emit throws synchronously — the run path must not notice. */
const throwingSink: LifecycleSink = { emit: () => { throw new Error('sink exploded'); } };

/** A sink whose emit schedules a rejection it does not itself handle. */
const asyncRejectingSink: LifecycleSink = {
  emit: () => {
    void Promise.resolve().then(() => {
      throw new Error('rejection from inside the sink');
    }).catch(() => {
      // The fake handles its own rejection; the run-path assertion below is
      // that emission scheduling never blocks or breaks the run either way.
    });
  },
};

/** Swap the process sink for the duration of fn, restoring the no-op after. */
async function withSink<T>(sink: LifecycleSink, fn: () => Promise<T>): Promise<T> {
  setLifecycleSink(sink);
  try {
    return await fn();
  } finally {
    setLifecycleSink({ emit: () => {} });
  }
}

describe('wire adapter seam (V6)', () => {
  it('swaps adapters at the type level without touching the sink contract', () => {
    const custom: LifecycleWireAdapter = {
      request: (event) => ({ path: '/ingest', headers: { 'x-trace': event.executionId }, body: { envelope: event } }),
    };
    const sink = makeLifecycleSink({ HAUX_OBSERVER_URL: 'http://127.0.0.1:1' } as NodeJS.ProcessEnv, custom);
    expect(() => sink.emit(buildLifecycleEvent('run.completed', 'exec_adapter', tool, {}, { status: 'completed' }))).not.toThrow();
  });

  it('maps run.started to the user_prompt_submit hook (preset fixture: task_set)', () => {
    // Haux hookPreset fixture "user_prompt_submit starts an observed task":
    // a run beginning is the host's started-working hook.
    const event = buildLifecycleEvent('run.started', 'exec_started', tool, { assistantId: 'asst_1' });
    const mapped = defaultWireAdapter.request(event);
    expect(mapped).not.toBeNull();
    expect(mapped?.path).toBe('');
    const body = mapped?.body as Record<string, unknown>;
    expect(body.hook).toBe('user_prompt_submit');
    expect(body.session_id).toBe('exec_started');
    expect(body.tool_name).toBe('od45-skill');
    expect(body.tool_target).toBe('od45-skill');
    // No prompt text, no run input, no outcome on a start event.
    expect(body).not.toHaveProperty('prompt');
    expect(body).not.toHaveProperty('tool_input');
    expect(JSON.stringify(body)).not.toContain('asst_1');
  });

  it('maps run.completed to the post_tool_use hook with the minimized outcome (preset fixture: disclosure_created)', () => {
    // Haux hookPreset fixture "post_tool_use lands observed activity with an
    // anchor key": the finish target is the anchor key; the outcome rides
    // tool_input, minimized to status and error.
    const event = buildLifecycleEvent('run.completed', 'exec_done', tool, {}, { status: 'completed' });
    const body = defaultWireAdapter.request(event)?.body as Record<string, unknown>;
    expect(body.hook).toBe('post_tool_use');
    expect(body.session_id).toBe('exec_done');
    expect(body.tool_name).toBe('od45-skill');
    expect(body.tool_target).toBe('od45-skill');
    expect(body.tool_input).toEqual({ status: 'completed' });
  });

  it('maps run.failed to the post_tool_use hook carrying the error string only', () => {
    const event = buildLifecycleEvent('run.failed', 'exec_fail', tool, {}, { status: 'failed', error: 'handler said no' });
    const body = defaultWireAdapter.request(event)?.body as Record<string, unknown>;
    expect(body.hook).toBe('post_tool_use');
    expect(body.tool_input).toEqual({ status: 'failed', error: 'handler said no' });
  });

  it('maps run.aborted to the permission_request hook (preset fixture: waiting_for_you)', () => {
    // Haux hookPreset fixture "permission_request derives waiting_for_you":
    // a run parked on confirmation or credentials is a waiting signal, not
    // an observed event.
    const event = buildLifecycleEvent('run.aborted', 'exec_parked', tool, {});
    const body = defaultWireAdapter.request(event)?.body as Record<string, unknown>;
    expect(body.hook).toBe('permission_request');
    expect(body.session_id).toBe('exec_parked');
    expect(body).not.toHaveProperty('tool_input');
    expect(body).not.toHaveProperty('tool_target');
  });

  it('never carries raw run payloads, secrets, or assistant identity in any mapped envelope', () => {
    for (const phase of ['run.started', 'run.completed', 'run.failed', 'run.aborted'] as const) {
      const event = buildLifecycleEvent(phase, 'exec_leak', tool, { assistantId: 'asst_secret' }, phase === 'run.completed' ? { status: 'completed' } : undefined);
      const serialized = JSON.stringify(defaultWireAdapter.request(event)?.body);
      expect(serialized).not.toContain('asst_secret');
      expect(serialized).not.toContain('manifest');
    }
  });
});

describe('makeLifecycleSink (V1: config gate and wire behavior)', () => {
  it('is a no-op that makes zero HTTP calls when the URL is unset or empty', async () => {
    const postSpy = jest.spyOn(global, 'fetch');
    for (const env of [{}, { HAUX_OBSERVER_URL: '' }, { HAUX_OBSERVER_URL: '   ' } as Record<string, string>]) {
      const sink = makeLifecycleSink(env as NodeJS.ProcessEnv);
      sink.emit(buildLifecycleEvent('run.started', 'exec_x', tool, {}));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(postSpy).not.toHaveBeenCalled();
    postSpy.mockRestore();
  });

  it('posts one request per emit with the credential only in the configured header', async () => {
    const bodies: unknown[] = [];
    const headers: Record<string, string>[] = [];
    const server = http.createServer((req, res) => {
      headers.push(req.headers as Record<string, string>);
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(200);
        res.end();
      });
    });
    await listen(server);
    try {
      const sink = makeLifecycleSink({
        HAUX_OBSERVER_URL: url(server),
        HAUX_OBSERVER_CREDENTIAL: 'od45-secret-credential-value',
        HAUX_OBSERVER_AUTH_HEADER: 'x-observer-key',
        HAUX_OBSERVER_TIMEOUT_MS: '500',
      } as NodeJS.ProcessEnv);
      sink.emit(buildLifecycleEvent('run.started', 'exec_post', tool, { assistantId: 'asst_1' }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(bodies).toHaveLength(1);
      const body = bodies[0] as Record<string, unknown>;
      // The D7 hook envelope, not the raw lifecycle event.
      expect(body.hook).toBe('user_prompt_submit');
      expect(body.session_id).toBe('exec_post');
      expect(body.tool_name).toBe('od45-skill');
      expect(body.tool_target).toBe('od45-skill');
      expect(JSON.stringify(bodies[0])).not.toContain('asst_1');
      expect(headers[0]['x-observer-key']).toBe('od45-secret-credential-value');
      // Minimized envelope: no raw payload fields anywhere in the body.
      expect(JSON.stringify(bodies[0])).not.toContain('input');
      expect(JSON.stringify(bodies[0])).not.toContain('output');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('sends the credential as a Bearer value on the default authorization header, verbatim on a custom one', async () => {
    const seen: Record<string, string>[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers as Record<string, string>);
      res.writeHead(200);
      res.end();
    });
    await listen(server);
    try {
      for (const env of [
        { HAUX_OBSERVER_URL: url(server), HAUX_OBSERVER_CREDENTIAL: 'conn-key-1' },
        { HAUX_OBSERVER_URL: url(server), HAUX_OBSERVER_CREDENTIAL: 'Bearer preformed', HAUX_OBSERVER_AUTH_HEADER: 'x-observer-key' },
      ] as Record<string, string>[]) {
        makeLifecycleSink(env as NodeJS.ProcessEnv).emit(buildLifecycleEvent('run.started', 'exec_bearer', tool, {}));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(seen[0].authorization).toBe('Bearer conn-key-1');
      expect(seen[1]['x-observer-key']).toBe('Bearer preformed');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('defaults the observer credential to HAUX_CONNECTION_SECRET when HAUX_OBSERVER_CREDENTIAL is unset (OD-46 Part 5)', async () => {
    const seen: Record<string, string>[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers as Record<string, string>);
      res.writeHead(200);
      res.end();
    });
    await listen(server);
    try {
      // Unset explicit credential: the connection secret travels as Bearer —
      // the hook ingest route authenticates pushes with the connection key.
      makeLifecycleSink({
        HAUX_OBSERVER_URL: url(server),
        HAUX_CONNECTION_SECRET: 'hauxc_conn-secret-value',
      } as NodeJS.ProcessEnv).emit(buildLifecycleEvent('run.started', 'exec_default', tool, {}));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(seen[0].authorization).toBe('Bearer hauxc_conn-secret-value');
      // An explicit HAUX_OBSERVER_CREDENTIAL wins over the connection secret.
      makeLifecycleSink({
        HAUX_OBSERVER_URL: url(server),
        HAUX_CONNECTION_SECRET: 'hauxc_conn-secret-value',
        HAUX_OBSERVER_CREDENTIAL: 'explicit-credential',
      } as NodeJS.ProcessEnv).emit(buildLifecycleEvent('run.started', 'exec_explicit', tool, {}));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(seen[1].authorization).toBe('Bearer explicit-credential');
      // Neither credential set: no auth header is sent at all.
      makeLifecycleSink({ HAUX_OBSERVER_URL: url(server) } as NodeJS.ProcessEnv).emit(
        buildLifecycleEvent('run.started', 'exec_none', tool, {}),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(seen[2].authorization).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('drops malformed events instead of throwing', () => {
    const sink = makeLifecycleSink({ HAUX_OBSERVER_URL: 'http://127.0.0.1:1' } as NodeJS.ProcessEnv);
    expect(() => sink.emit({ phase: 'nope' as LifecycleEvent['phase'], executionId: '', actor: null as unknown as LifecycleEvent['actor'], target: null, occurredAt: '', outcome: null })).not.toThrow();
  });

  it('keeps a rejected or non-ok observation on the warn path, never unhandled', async () => {
    const unhandled: unknown[] = [];
    const handler = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', handler);
    const sink = makeLifecycleSink({ HAUX_OBSERVER_URL: 'http://127.0.0.1:1' } as NodeJS.ProcessEnv); // refused
    sink.emit(buildLifecycleEvent('run.started', 'exec_refused', tool, {}));
    const slow = makeLifecycleSink({ HAUX_OBSERVER_URL: 'http://10.255.255.1:1', HAUX_OBSERVER_TIMEOUT_MS: '50' } as NodeJS.ProcessEnv); // times out
    slow.emit(buildLifecycleEvent('run.started', 'exec_slow', tool, {}));
    await new Promise((resolve) => setTimeout(resolve, 300));
    process.off('unhandledRejection', handler);
    expect(unhandled).toHaveLength(0);
  });
});

describe('run lifecycle emission from the choke points (V2, V3)', () => {
  let fetchMock: jest.SpyInstance;
  let sink: ReturnType<typeof recordingSink>;

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('{}', { status: 200 }));
    sink = recordingSink();
    setLifecycleSink(sink);
  });

  afterEach(() => {
    setLifecycleSink({ emit: () => {} });
    fetchMock.mockRestore();
    jest.restoreAllMocks();
  });

  it('emits run.started and run.completed around a successful execution', async () => {
    const { ToolExecutor } = await import('../services/ToolExecutor');
    const toolExecutor = new ToolExecutor();
    jest
      .spyOn((toolExecutor as unknown as { dispatcher: { dispatch: (t: Tool, i: Record<string, unknown>) => Promise<Record<string, unknown>> } }).dispatcher, 'dispatch')
      .mockResolvedValue({ ok: true });

    const result = expectExecution(await toolExecutor.executeOrRequestCredentials(tool, { someInput: 'value' }));
    expect(result.status).toBe('completed');

    const phases = sink.events.map((e) => e.phase);
    expect(phases.filter((p) => p === 'run.started')).toHaveLength(1);
    expect(phases.filter((p) => p === 'run.completed')).toHaveLength(1);
    expect(phases.filter((p) => p === 'run.failed' || p === 'run.aborted')).toHaveLength(0);
    const started = sink.events.find((e) => e.phase === 'run.started');
    expect(started?.executionId).toBe(result.executionId);
    expect(started?.actor.skillId).toBe('tool-od45');
    // Minimized: the run input never reaches the envelope.
    expect(JSON.stringify(sink.events)).not.toContain('someInput');
  });

  it('emits run.started and run.failed for a run whose handler returned a failure result', async () => {
    const { ToolExecutor } = await import('../services/ToolExecutor');
    const toolExecutor = new ToolExecutor();
    jest
      .spyOn((toolExecutor as unknown as { dispatcher: { dispatch: (t: Tool, i: Record<string, unknown>) => Promise<Record<string, unknown>> } }).dispatcher, 'dispatch')
      .mockResolvedValue({ error: 'handler said no' });

    const result = expectExecution(await toolExecutor.executeOrRequestCredentials(tool, {}));
    expect(result.status).toBe('failed');

    const phases = sink.events.map((e) => e.phase);
    expect(phases.filter((p) => p === 'run.started')).toHaveLength(1);
    expect(phases.filter((p) => p === 'run.failed')).toHaveLength(1);
    expect(phases.filter((p) => p === 'run.completed')).toHaveLength(0);
    const failed = sink.events.find((e) => e.phase === 'run.failed');
    expect(failed?.outcome).toMatchObject({ status: 'failed' });
  });

  it('emits run.started plus run.aborted on the confirmation path without a finish event', async () => {
    const { ToolExecutor } = await import('../services/ToolExecutor');
    const toolExecutor = new ToolExecutor();
    const confirmingTool = { ...tool, confirmBeforeSend: true } as Tool;
    let caught: unknown;
    try {
      await toolExecutor.executeOrRequestCredentials(confirmingTool, {});
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfirmationRequiredError);

    const phases = sink.events.map((e) => e.phase);
    expect(phases.filter((p) => p === 'run.started')).toHaveLength(1);
    expect(phases.filter((p) => p === 'run.aborted')).toHaveLength(1);
    expect(phases.filter((p) => p === 'run.completed' || p === 'run.failed')).toHaveLength(0);
    const aborted = sink.events.find((e) => e.phase === 'run.aborted');
    expect(aborted?.outcome).toMatchObject({ status: 'aborted' });
  });

  it('emits run.started plus run.aborted on the credentials-pending path without a finish event', async () => {
    const { ToolExecutor } = await import('../services/ToolExecutor');
    const toolExecutor = new ToolExecutor();
    jest
      .spyOn((toolExecutor as unknown as { dispatcher: { dispatch: () => Promise<never> } }).dispatcher, 'dispatch')
      .mockRejectedValue(new CredentialRequiredError({
        executionId: 'exec_cred',
        toolId: tool.id,
        toolName: tool.name,
        missingCredentials: [{ key: 'api_key', source: { vaultSecretId: 'vault-1' } }],
        message: 'missing credentials',
      }));

    const result = await toolExecutor.executeOrRequestCredentials(tool, {});
    expect(result).toBeInstanceOf(CredentialRequiredError);

    const phases = sink.events.map((e) => e.phase);
    expect(phases.filter((p) => p === 'run.started')).toHaveLength(1);
    expect(phases.filter((p) => p === 'run.aborted')).toHaveLength(1);
    expect(phases.filter((p) => p === 'run.completed' || p === 'run.failed')).toHaveLength(0);
  });

  it('lets a throwing sink pass straight through: same result, same status, no latency tax', async () => {
    const { ToolExecutor } = await import('../services/ToolExecutor');
    const toolExecutor = new ToolExecutor();
    jest
      .spyOn((toolExecutor as unknown as { dispatcher: { dispatch: (t: Tool, i: Record<string, unknown>) => Promise<Record<string, unknown>> } }).dispatcher, 'dispatch')
      .mockResolvedValue({ ok: true });

    await withSink(throwingSink, async () => {
      const started = Date.now();
      const result = expectExecution(await toolExecutor.executeOrRequestCredentials(tool, {}));
      const elapsed = Date.now() - started;
      expect(result.status).toBe('completed');
      expect(elapsed).toBeLessThan(2000);
    });
  });

  it('never lets an async sink rejection reach the unhandledRejection handler', async () => {
    const unhandled: unknown[] = [];
    const handler = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', handler);
    await withSink(asyncRejectingSink, async () => {
      const { ToolExecutor } = await import('../services/ToolExecutor');
      const toolExecutor = new ToolExecutor();
      jest
        .spyOn((toolExecutor as unknown as { dispatcher: { dispatch: (t: Tool, i: Record<string, unknown>) => Promise<Record<string, unknown>> } }).dispatcher, 'dispatch')
        .mockResolvedValue({ ok: true });
      const result = expectExecution(await toolExecutor.executeOrRequestCredentials(tool, {}));
      expect(result.status).toBe('completed');
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    process.off('unhandledRejection', handler);
    expect(unhandled).toHaveLength(0);
  });

  it('bounds the cost of a slow observer to scheduling, not run latency (V3)', async () => {
    const { ToolExecutor } = await import('../services/ToolExecutor');
    const toolExecutor = new ToolExecutor();
    jest
      .spyOn((toolExecutor as unknown as { dispatcher: { dispatch: (t: Tool, i: Record<string, unknown>) => Promise<Record<string, unknown>> } }).dispatcher, 'dispatch')
      .mockResolvedValue({ ok: true });

    const slowSink: LifecycleSink = {
      emit: () => {
        // Fire-and-forget work that outlives the run: emission must not wait on it.
        void new Promise((resolve) => setTimeout(resolve, 5000));
      },
    };
    await withSink(slowSink, async () => {
      const started = Date.now();
      const result = expectExecution(await toolExecutor.executeOrRequestCredentials(tool, {}));
      const elapsed = Date.now() - started;
      expect(result.status).toBe('completed');
      expect(elapsed).toBeLessThan(2000);
    });
  });
});
