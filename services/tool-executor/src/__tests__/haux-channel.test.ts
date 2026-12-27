// Haux outbound channel tests (v0.13.2 backend contract).
//
// Verifies: the channel opens via WebSocket, receives command frames,
// deduplicates on commandId, only handles run.start (rejects the rest with
// `no handler`), rejects unknown agents with `unknown_agent`, reports
// `accepted` then `completed`/`failed` with the actual outcome, and posts
// results back via POST /v1/connections/:id/channel.

const postResultMock = jest.fn();
const executeOrRequestCredentialsMock = jest.fn();

// Capture the WebSocket instance created so we can simulate frames.
let mockWsInstance: unknown = null;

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
      expect(mockWsInstance.readyState).toBe(1);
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
});
