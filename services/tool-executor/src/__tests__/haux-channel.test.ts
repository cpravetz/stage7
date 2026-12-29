// Haux outbound channel tests (v0.13.2 backend contract).
//
// Verifies: the channel opens via WebSocket, receives command frames,
// deduplicates on commandId, only handles run.start (rejects the rest with
// `no handler`), rejects unknown agents with `unknown_agent`, reports
// `accepted` then `completed`/`failed` with the actual outcome, and posts
// results back via POST /v1/connections/:id/channel.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const postResultMock = jest.fn();
const executeOrRequestCredentialsMock = jest.fn();

// Capture the WebSocket instance created so we can simulate frames.
let mockWsInstance: { emitMessage(data: Buffer): void; readyState: number } | null = null;

jest.mock('ws', () => {
  class MockWebSocket {
    static OPEN = 1;
    readyState = 1;
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: ((err: Error) => void) | null = null;
    private messageHandlers: Array<(data: Buffer) => void> = [];
    private openHandlers: Array<() => void> = [];
    private closeHandlers: Array<() => void> = [];
    close() { this.readyState = 3; this.closeHandlers.forEach((h) => h()); }
    on(event: string, handler: (...args: unknown[]) => void) {
      if (event === 'message') this.messageHandlers.push(handler as (data: Buffer) => void);
      if (event === 'open') this.openHandlers.push(handler as () => void);
      if (event === 'close') this.closeHandlers.push(handler as () => void);
    }
    constructor(_url: string, _opts: unknown) {
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      mockWsInstance = this;
      this.readyState = 1;
      // Emit open after the constructor returns so listeners are attached.
      queueMicrotask(() => {
        this.openHandlers.forEach((h) => h());
        this.onopen?.();
      });
    }
    send() {}
    /** Test helper: emit a message frame. */
    emitMessage(data: Buffer) { this.messageHandlers.forEach((h) => h(data)); }
  }
  (MockWebSocket as { OPEN: number }).OPEN = 1;
  return { WebSocket: MockWebSocket };
});

jest.mock('../utils/sharedInstance', () => ({
  toolRegistry: {
    get: (id: string) =>
      id === 'career-test' ? { id: 'career-test', name: 'Career Test', inputSchema: {} } : null,
  },
  executor: { executeOrRequestCredentials: (...args: unknown[]) => executeOrRequestCredentialsMock(...args) },
}));

jest.mock('@stage7/shared', () => ({
  ...jest.requireActual('@stage7/shared'),
  httpRequest: (...args: unknown[]) => postResultMock(...args),
}));

import {
  startHauxChannel,
  stopHauxChannel,
  resetChannelState,
  DECLARATION,
} from '../haux/adapter';

const ORIGIN = 'http://localhost:8787';
const CONNECTION_ID = 'conn_test';
const SECRET = 'test-secret';

function postFrame(payload: unknown) {
  if (mockWsInstance?.emitMessage) {
    mockWsInstance.emitMessage(Buffer.from(JSON.stringify(payload)));
  }
}

/** Wait for async command handling to complete. */
async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 150));
}

/** Find all posted result bodies by commandId. */
function postedResults(commandId: string): Record<string, unknown>[] {
  return postResultMock.mock.calls
    .filter((c) => {
      const body = typeof c[1]?.body === 'string' ? JSON.parse(c[1].body) : c[1]?.body;
      return body && body.commandId === commandId;
    })
    .map((c) => (typeof c[1]?.body === 'string' ? JSON.parse(c[1].body) : c[1]?.body));
}

describe('Haux backend channel', () => {
  beforeEach(() => {
    postResultMock.mockReset();
    executeOrRequestCredentialsMock.mockReset();
    mockWsInstance = null;
    resetChannelState();
  });

  afterEach(() => {
    stopHauxChannel();
  });

  describe('declaration', () => {
    it('declares only run.start and partial coverage', () => {
      expect(DECLARATION.connectionCommands).toEqual(['run.start']);
      expect(DECLARATION.coverage).toBe('partial');
      for (const agent of DECLARATION.agents) {
        expect(agent.commands).toEqual(['run.start']);
        expect(agent.purpose).toBeTruthy();
        expect(agent.reports).toEqual([]);
        expect(agent.inputSchema).toBeTruthy();
      }
    });

    it('declares the career assistant with a purpose', () => {
      const career = DECLARATION.agents.find((a) => a.id === 'career');
      expect(career).toBeDefined();
      expect(career?.name).toBe('Career & Executive Search Assistant');
      expect(career?.purpose).toBeTruthy();
      expect(career?.commands).toEqual(['run.start']);
    });
  });

  describe('channel lifecycle', () => {
    it('opens via WebSocket', async () => {
      await startHauxChannel(ORIGIN, CONNECTION_ID, SECRET);
      expect(mockWsInstance).not.toBeNull();
      expect(mockWsInstance?.readyState).toBe(1);
      stopHauxChannel();
    });
  });

  describe('command handling', () => {
    it('reports accepted then completed with the actual outcome', async () => {
      executeOrRequestCredentialsMock.mockResolvedValue({
        status: 'completed',
        output: { answer: 'job search done' },
        error: undefined,
      });

      await startHauxChannel(ORIGIN, CONNECTION_ID, SECRET);

      postFrame({
        kind: 'command',
        command: {
          commandId: 'cmd-1',
          type: 'run.start',
          agentId: 'career',
          payload: { toolId: 'career-test', input: { query: 'jobs' } },
        },
      });

      await flush();

      // First result: accepted
      const results1 = postedResults('cmd-1');
      expect(results1[0]).toMatchObject({ commandId: 'cmd-1', status: 'accepted' });

      // Second result: completed with the actual outcome
      expect(results1[1]).toMatchObject({ commandId: 'cmd-1', status: 'completed' });
    });

    it('rejects run.stop with no handler', async () => {
      executeOrRequestCredentialsMock.mockResolvedValue({
        status: 'completed',
        output: {},
        error: undefined,
      });

      await startHauxChannel(ORIGIN, CONNECTION_ID, SECRET);

      postFrame({
        kind: 'command',
        command: { commandId: 'cmd-stop', type: 'run.stop', agentId: 'career' },
      });

      await flush();

      const rejected = postedResults('cmd-stop');
      expect(rejected[0]).toMatchObject({ commandId: 'cmd-stop', status: 'rejected', error: 'no handler' });
    });

    it('rejects unknown agent with unknown_agent', async () => {
      await startHauxChannel(ORIGIN, CONNECTION_ID, SECRET);

      postFrame({
        kind: 'command',
        command: { commandId: 'cmd-unknown', type: 'run.start', agentId: 'nonexistent' },
      });

      await flush();

      const rejected = postedResults('cmd-unknown');
      expect(rejected[0]).toMatchObject({ commandId: 'cmd-unknown', status: 'rejected', error: 'unknown_agent' });
    });

    it('accepts the worker-pool alias songwriter and runs the canonical songwriting assistant', async () => {
      executeOrRequestCredentialsMock.mockResolvedValue({ status: 'completed', output: {}, error: undefined });
      await startHauxChannel(ORIGIN, CONNECTION_ID, SECRET, 'tenant-dev');

      postFrame({
        kind: 'command',
        command: { commandId: 'cmd-alias', type: 'run.start', agentId: 'songwriter', payload: { toolId: 'career-test', input: {} } },
      });
      await flush();

      expect(postedResults('cmd-alias').some((r) => r.status === 'accepted')).toBe(true);
      expect(executeOrRequestCredentialsMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        undefined,
        expect.objectContaining({ assistantId: 'songwriting', context: { tenantId: 'tenant-dev' } }),
      );
    });

    it('runs a Haux-started run under the tenant that owns the connection, not a hard-coded default', async () => {
      executeOrRequestCredentialsMock.mockResolvedValue({ status: 'completed', output: {}, error: undefined });
      await startHauxChannel(ORIGIN, CONNECTION_ID, SECRET, 'tenant-dev');

      postFrame({
        kind: 'command',
        command: { commandId: 'cmd-tenant', type: 'run.start', agentId: 'career', payload: { toolId: 'career-test', input: {} } },
      });
      await flush();

      expect(executeOrRequestCredentialsMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        undefined,
        expect.objectContaining({ context: { tenantId: 'tenant-dev' } }),
      );
    });

    it('deduplicates on commandId — redelivery does not re-run', async () => {
      executeOrRequestCredentialsMock.mockResolvedValue({
        status: 'completed',
        output: {},
        error: undefined,
      });

      await startHauxChannel(ORIGIN, CONNECTION_ID, SECRET);

      const cmd = {
        kind: 'command',
        command: {
          commandId: 'cmd-dedup',
          type: 'run.start',
          agentId: 'career',
          payload: { toolId: 'career-test', input: {} },
        },
      };

      // Send the same command twice (redelivery)
      postFrame(cmd);
      postFrame(cmd);

      await flush();

      // executeOrRequestCredentials should be called exactly once
      expect(executeOrRequestCredentialsMock).toHaveBeenCalledTimes(1);
    });

    it('reports failed when the run fails', async () => {
      executeOrRequestCredentialsMock.mockResolvedValue({
        status: 'failed',
        output: { error: 'search failed' },
        error: 'search failed',
      });

      await startHauxChannel(ORIGIN, CONNECTION_ID, SECRET);

      postFrame({
        kind: 'command',
        command: {
          commandId: 'cmd-fail',
          type: 'run.start',
          agentId: 'career',
          payload: { toolId: 'career-test', input: {} },
        },
      });

      await flush();

      const failed = postedResults('cmd-fail');
      expect(failed[failed.length - 1]).toMatchObject({ commandId: 'cmd-fail', status: 'failed' });
    });
  });

  // The settings round trip: Haux writes settings with `agent.update`
  // commands; stage7 validates against the authored schema, persists them,
  // and reports the settings now in force.
  describe('agent.update (settings round trip)', () => {
    let settingsDir: string;

    beforeEach(() => {
      settingsDir = mkdtempSync(join(tmpdir(), 'haux-channel-settings-'));
      process.env.HAUX_SETTINGS_DIR = settingsDir;
    });

    afterEach(() => {
      delete process.env.HAUX_SETTINGS_DIR;
      rmSync(settingsDir, { recursive: true, force: true });
    });

    async function sendAgentUpdate(commandId: string, payload: unknown): Promise<void> {
      await startHauxChannel(ORIGIN, CONNECTION_ID, SECRET);
      postFrame({
        kind: 'command',
        command: { commandId, type: 'agent.update', agentId: 'career', payload },
      });
      await flush();
    }

    it('accepts, persists, and acknowledges valid settings', async () => {
      await sendAgentUpdate('cmd-settings', { settings: { maxPerBoard: 10, dryRun: false } });

      const results = postedResults('cmd-settings');
      expect(results[0]).toMatchObject({ commandId: 'cmd-settings', status: 'accepted' });
      expect(results[1]).toMatchObject({
        commandId: 'cmd-settings',
        status: 'completed',
        result: { settings: { maxPerBoard: 10, dryRun: false } },
      });
      // The settings actually persisted to the assistant's document.
      expect(JSON.parse(readFileSync(join(settingsDir, 'career.json'), 'utf8'))).toEqual({
        maxPerBoard: 10,
        dryRun: false,
      });
    });

    it('refuses invalid values without persisting', async () => {
      await sendAgentUpdate('cmd-invalid', { settings: { maxPerBoard: 'ten' } });
      expect(postedResults('cmd-invalid')[1]).toMatchObject({ status: 'failed', error: /maxPerBoard/ });
      expect(existsSync(join(settingsDir, 'career.json'))).toBe(false);

      await sendAgentUpdate('cmd-unknown-key', { settings: { notASetting: 1 } });
      expect(postedResults('cmd-unknown-key')[1]).toMatchObject({ status: 'failed', error: /notASetting/ });

      await sendAgentUpdate('cmd-no-settings', { something: 'else' });
      expect(postedResults('cmd-no-settings')[1]).toMatchObject({ status: 'failed', error: /settings/ });
    });

    it('applies persisted settings as defaults on a later run.start, payload wins', async () => {
      executeOrRequestCredentialsMock.mockResolvedValue({ status: 'completed', output: {}, error: undefined });
      await sendAgentUpdate('cmd-store', { settings: { maxPerBoard: 10, dryRun: false } });

      await startHauxChannel(ORIGIN, CONNECTION_ID, SECRET);
      postFrame({
        kind: 'command',
        command: {
          commandId: 'cmd-run',
          type: 'run.start',
          agentId: 'career',
          payload: { toolId: 'career-test', input: { config: { maxPerBoard: 5 } } },
        },
      });
      await flush();

      const runInput = executeOrRequestCredentialsMock.mock.calls.at(-1)![1] as Record<string, unknown>;
      // Stored setting applied where the payload left it unset; payload value kept.
      expect((runInput.config as Record<string, unknown>).maxPerBoard).toBe(5);
      expect(runInput.dryRun).toBe(false);
    });
  });
});
