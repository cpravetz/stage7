/**
 * Haux core-path emission suite (OD-53 D4 rework, review finding 3).
 *
 * The seam suite (haux-run-seam.test.ts) pins the wire contract by driving
 * `recordHauxPresence` directly. This suite drives the REAL core run paths —
 * `ToolExecutor.execute`, `executeOrRequestCredentials`,
 * `dispatchOutcomeEvent`, and the clarification pause — through to the wire
 * with a recording httpRequest fake, asserting the posted envelope sequence
 * per call site. A regression that drops a phase's emission, or that posts a
 * credential park without its sourced `CredentialRequest.message` reason,
 * fails here instead of passing silently.
 */

const httpRequestMock = jest.fn();

jest.mock('@stage7/shared', () => {
  const actual = jest.requireActual('@stage7/shared');
  return { ...actual, httpRequest: (...args: unknown[]) => httpRequestMock(...args) };
});

const decryptVaultSecretMock = jest.fn();

jest.mock('../utils/vaultClient', () => ({
  ...jest.requireActual('../utils/vaultClient'),
  decryptVaultSecret: (...args: unknown[]) => decryptVaultSecretMock(...args),
}));

import { ToolExecutor } from '../services/ToolExecutor';
import { dispatchOutcomeEvent } from '../services/tool-executor-events';
import { pauseForClarification } from '../services/tool-executor-credentials';
import { CredentialRequiredError } from '../types';
import type { Tool, CredentialRequest, ToolExecution } from '../types';
import type { ToolExecutorState } from '../services/tool-executor-state';
import type { HauxHookEnvelope } from '../haux/hook-envelope';

const HOOK_URL = 'http://localhost:5173/v1/connections/conn_backend/hooks';

/** Run options carrying the tenant the fake settings document is scoped to. */
const RUN_OPTS = { assistantId: 'career', context: { tenantId: 'tenant-test' } };

/** Record the run's execution context so the failed/aborted seam finds the tenant. */
function seedTenantContext(executor: ToolExecutor, executionId: string): void {
  stateOf(executor).executionContexts.set(executionId, { context: { tenantId: 'tenant-test' } });
}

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

/** A jest spy over the executor's private dispatcher.dispatch. */
function dispatcherOf(executor: ToolExecutor): jest.SpyInstance<Promise<unknown>> {
  return jest.spyOn(
    (executor as unknown as { dispatcher: { dispatch: (...args: unknown[]) => Promise<unknown> } }).dispatcher,
    'dispatch',
  );
}

function stateOf(executor: ToolExecutor): ToolExecutorState {
  return executor as unknown as ToolExecutorState;
}

/** Drain the seam's fire-and-forget POST microtasks. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

/** The hook POSTs only — the tenant-config settings reads also ride the fake. */
function hookPosts(): Array<[string, { body: string }]> {
  return httpRequestMock.mock.calls.filter(([, init]) => {
    const body = (init as { body?: unknown } | undefined)?.body;
    return typeof body === 'string' && (body as string).includes('"hook"');
  }) as Array<[string, { body: string }]>;
}

/** The posted envelope of the nth hook POST, parsed. Calls are 1-based. */
function postedBody(n = 1): HauxHookEnvelope {
  const raw = hookPosts()[n - 1][1].body as string;
  return JSON.parse(raw) as HauxHookEnvelope;
}

function postedHooks(): string[] {
  return hookPosts().map((call) => (JSON.parse(call[1].body as string) as HauxHookEnvelope).hook);
}

function credentialRequest(overrides: Partial<CredentialRequest> = {}): CredentialRequest {
  return {
    executionId: 'exec_unassigned',
    toolId: 'career-search-listings',
    toolName: 'Search Job Listings',
    missingCredentials: [{ key: 'api_key', source: {}, label: 'API Key' }],
    message: 'Tool "Search Job Listings" requires credentials: API Key',
    ...overrides,
  };
}

beforeEach(() => {
  httpRequestMock.mockReset();
  decryptVaultSecretMock.mockReset();
  // The run tenant's configured connection (settings document + vault
  // secret) — the only resolution source.
  httpRequestMock.mockImplementation((url: string) => {
    if (String(url).includes('/api/artifacts/documents/')) {
      return Promise.resolve(new Response(
        JSON.stringify({ data: { connectionId: 'conn_backend', hookUrl: HOOK_URL } }),
        { status: 200 },
      ));
    }
    return Promise.resolve(new Response('{}', { status: 200 }));
  });
  decryptVaultSecretMock.mockResolvedValue({ ok: true, plaintext: 'test-connection-key' });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('execute: run.started → run.completed reaches the wire (core:79/215)', () => {
  it('posts user_prompt_submit then post_tool_use, in order, once each', async () => {
    const executor = new ToolExecutor();
    dispatcherOf(executor).mockResolvedValue({ status: 'ok' });

    const result = await executor.execute(makeTool(), {}, RUN_OPTS);
    await flush();

    expect(result.status).toBe('completed');
    expect(hookPosts()).toHaveLength(2);
    expect(postedHooks()).toEqual(['user_prompt_submit', 'post_tool_use']);
    expect(postedBody(2).tool_input).toEqual({ status: 'completed' });
    expect(postedBody(2).actor).toEqual({ id: 'career', name: 'Career & Executive Search Assistant' });
  });
});

describe('execute: a failed run reaches the wire as stop {failure: true} (core:229 → events:17)', () => {
  it('posts user_prompt_submit then stop, with the failure reason in tool_input', async () => {
    const executor = new ToolExecutor();
    dispatcherOf(executor).mockRejectedValue(new Error('provider exploded'));

    const result: ToolExecution = await executor.execute(makeTool(), {}, RUN_OPTS);
    await flush();

    expect(result.status).toBe('failed');
    expect(hookPosts()).toHaveLength(2);
    expect(postedHooks()).toEqual(['user_prompt_submit', 'stop']);
    const failure = postedBody(2);
    expect(failure.failure).toBe(true);
    expect(failure.tool_input).toEqual({ status: 'failed', error: 'provider exploded' });
  });
});

describe('executeOrRequestCredentials: a credential-parked run carries the sourced request message (core:430)', () => {
  it('the permission_request reason is the CredentialRequest.message, never a static literal', async () => {
    const executor = new ToolExecutor();
    const request = credentialRequest({ executionId: 'exec_cred_1' });
    dispatcherOf(executor).mockRejectedValue(new CredentialRequiredError(request));

    const result = await executor.executeOrRequestCredentials(makeTool(), {}, undefined, RUN_OPTS);
    await flush();

    expect(result).toBeInstanceOf(CredentialRequiredError);
    expect(hookPosts()).toHaveLength(2);
    expect(postedHooks()).toEqual(['user_prompt_submit', 'permission_request']);
    const parked = postedBody(2);
    expect(parked.tool_input).toEqual({
      status: 'waiting',
      reason: 'Tool "Search Job Listings" requires credentials: API Key',
    });
  });
});

describe('executeOrRequestCredentials: completion reaches the wire (core:298/424)', () => {
  it('posts user_prompt_submit then post_tool_use, once each', async () => {
    const executor = new ToolExecutor();
    dispatcherOf(executor).mockResolvedValue({ status: 'ok' });

    await executor.executeOrRequestCredentials(makeTool(), {}, undefined, RUN_OPTS);
    await flush();

    expect(hookPosts()).toHaveLength(2);
    expect(postedHooks()).toEqual(['user_prompt_submit', 'post_tool_use']);
    expect(postedBody(2).tool_input).toEqual({ status: 'completed' });
  });
});

describe('dispatchOutcomeEvent: the events seam posts the documented envelope (events:17)', () => {
  it('an aborted (credential-parked) outcome posts permission_request with the sourced reason text', async () => {
    const executor = new ToolExecutor();
    const request = credentialRequest({ executionId: 'exec_direct_1' });
    seedTenantContext(executor, 'exec_direct_1');

    dispatchOutcomeEvent(stateOf(executor), makeTool(), 'aborted', request.message, undefined, 'career', 'exec_direct_1');
    await flush();

    expect(hookPosts()).toHaveLength(1);
    const parked = postedBody();
    expect(parked.hook).toBe('permission_request');
    expect(parked.session_id).toBe('exec_direct_1');
    expect(parked.tool_input).toEqual({
      status: 'waiting',
      reason: 'Tool "Search Job Listings" requires credentials: API Key',
    });
    expect(parked.actor).toEqual({ id: 'career', name: 'Career & Executive Search Assistant' });
  });

  it('a failed outcome posts stop {failure: true} with the error text', async () => {
    const executor = new ToolExecutor();
    seedTenantContext(executor, 'exec_direct_2');

    dispatchOutcomeEvent(stateOf(executor), makeTool(), 'failed', 'boom', undefined, 'career', 'exec_direct_2');
    await flush();

    expect(hookPosts()).toHaveLength(1);
    const failure = postedBody();
    expect(failure.hook).toBe('stop');
    expect(failure.failure).toBe(true);
    expect(failure.tool_input).toEqual({ status: 'failed', error: 'boom' });
  });
});

describe('pauseForClarification: the clarification wait carries the question as its reason (credentials:63)', () => {
  it('the permission_request reason is the sourced clarification question', async () => {
    const executor = new ToolExecutor();
    seedTenantContext(executor, 'exec_clarify_1');

    const result = await pauseForClarification(
      executor as unknown as Parameters<typeof pauseForClarification>[0],
      makeTool(),
      {},
      { status: 'ok' },
      'exec_clarify_1',
      new Date(),
      { question: 'Which job board should I search?', inputField: 'board' },
      RUN_OPTS,
    );
    await flush();

    expect(result.status).toBe('awaiting_input');
    expect(hookPosts()).toHaveLength(1);
    const parked = postedBody();
    expect(parked.hook).toBe('permission_request');
    expect(parked.tool_input).toEqual({ status: 'waiting', reason: 'Which job board should I search?' });
  });
});
