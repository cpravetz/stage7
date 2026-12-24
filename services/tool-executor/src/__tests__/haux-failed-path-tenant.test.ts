/**
 * Failed/aborted emission tenant-context suite (OD-54 D2).
 *
 * Pins the fix for the failed/aborted emission path that hard-coded
 * `tenantId: undefined` (tool-executor-events.ts): the events seam resolves
 * the run's tenant from the execution context recorded at run start, so a
 * failed or aborted run resolves the same tenant's connection as every other
 * phase. Drives the real `dispatchOutcomeEvent` with a state stub.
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

import { dispatchOutcomeEvent } from '../services/tool-executor-events';
import type { ToolExecutorState } from '../services/tool-executor-state';
import type { Tool } from '../types';

const NOW = new Date('2026-12-23T00:00:00.000Z');

function makeTool(): Tool {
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
  };
}

/** A minimal state stub: the events seam reads only executionContexts and events. */
function stateWith(context?: Record<string, unknown>): ToolExecutorState {
  const executionContexts = new Map<string, { workspaceId?: string; assistantId?: string; context?: Record<string, unknown> }>();
  if (context) {
    executionContexts.set('exec_tenant_1', { context });
  }
  return {
    executionContexts,
    events: {
      dispatchOutcomeEvent: () => undefined,
    },
  } as unknown as ToolExecutorState;
}

/** Drain the seam's fire-and-forget POST microtasks. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

/** The hook POSTs only — the artifacts config search also rides the fake. */
function hookPosts(): Array<[string, { body: string }]> {
  return httpRequestMock.mock.calls.filter(
    ([, init]) => init && typeof (init as { body?: unknown }).body === 'string' && ((init as { body: string }).body).includes('"hook"'),
  );
}

beforeEach(() => {
  httpRequestMock.mockReset();
  decryptVaultSecretMock.mockReset();
  // The tenant's configured connection (settings document + vault secret) —
  // the only resolution source.
  httpRequestMock.mockImplementation((url: string) => {
    if (String(url).includes('/api/artifacts/documents/')) {
      return Promise.resolve(new Response(
        JSON.stringify({
          data: {
            connectionId: 'conn_backend',
            hookUrl: 'http://localhost:5173/v1/connections/conn_backend/hooks',
          },
        }),
        { status: 200 },
      ));
    }
    return Promise.resolve(new Response('{}', { status: 200 }));
  });
  decryptVaultSecretMock.mockResolvedValue({ ok: true, plaintext: 'test-connection-key' });
});

describe('dispatchOutcomeEvent: the failed/aborted path resolves the run tenant (events:17)', () => {
  it('a failed run emits with the tenant from the recorded execution context', async () => {
    dispatchOutcomeEvent(
      stateWith({ tenantId: 'tenant-acme' }),
      makeTool(), 'failed', 'boom', undefined, 'career', 'exec_tenant_1',
    );
    await flush();

    expect(hookPosts()).toHaveLength(1);
    const body = JSON.parse(hookPosts()[0][1].body);
    expect(body.hook).toBe('stop');
    expect(body.failure).toBe(true);
  });

  it('an aborted run emits with the same tenant resolution', async () => {
    dispatchOutcomeEvent(
      stateWith({ tenantId: 'tenant-acme' }),
      makeTool(), 'aborted', 'awaiting user confirmation', undefined, 'career', 'exec_tenant_1',
    );
    await flush();

    expect(hookPosts()).toHaveLength(1);
    const body = JSON.parse(hookPosts()[0][1].body);
    expect(body.hook).toBe('permission_request');
  });

  it('a run whose context carries no tenant emits nothing — an unresolvable tenant is disabled', async () => {
    dispatchOutcomeEvent(
      stateWith({}), // context recorded, no tenantId in it
      makeTool(), 'failed', 'boom', undefined, 'career', 'exec_tenant_1',
    );
    await flush();

    // No tenant → no connection → the disabled contract, not a push to a
    // deployment-wide default.
    expect(hookPosts()).toHaveLength(0);
  });

  it('a run with no recorded context emits nothing for the same reason', async () => {
    dispatchOutcomeEvent(
      stateWith(), // nothing recorded for this execution
      makeTool(), 'failed', 'boom', undefined, 'career', 'exec_unknown_1',
    );
    await flush();

    expect(hookPosts()).toHaveLength(0);
  });

  it('no executionId emits nothing — unchanged contract', async () => {
    dispatchOutcomeEvent(
      stateWith({ tenantId: 'tenant-acme' }),
      makeTool(), 'failed', 'boom', undefined, 'career', undefined,
    );
    await flush();

    expect(httpRequestMock).not.toHaveBeenCalled();
  });
});
