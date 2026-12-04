/**
 * Honest store-write outcomes (OD-25 D4).
 *
 * A write-log entry used to record intent — the run pushed `{key, operation}`
 * *before* attempting the write, `writeLocal` swallowed every failure, and the
 * remote mirror's result was discarded. A store that lost a write was
 * indistinguishable from one that kept it. These tests drive the real sandbox
 * runtime against file fixtures and assert on what the sidecar log says after
 * the attempt: outcome, not intent.
 *
 * The tests load the runtime the way a skill loads it (plain CommonJS require),
 * as the migration tests do.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const runtime = require('../src/adk/shared/stage7-runtime.js') as {
  createRuntimeContext: (opts?: Record<string, unknown>) => any;
};

const STORE_WRITE_LOG = '.stage7-store-writes.json';
const GLOBAL_STORE_DIR = '/tmp/stage7-store';

const tmpDirs: string[] = [];
const ORIGINAL_ASSISTANT_HOME = process.env.ASSISTANT_HOME;
const ORIGINAL_ARTIFACTS_URL = process.env.ARTIFACTS_URL;
const ORIGINAL_SANDBOX_DIR = process.env.STAGE7_SANDBOX_DIR;

function newSandbox(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-write-outcome-'));
  tmpDirs.push(dir);
  process.env.STAGE7_SANDBOX_DIR = dir;
  return dir;
}

function newHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-write-outcome-home-'));
  tmpDirs.push(dir);
  process.env.ASSISTANT_HOME = dir;
  return dir;
}

function readSidecar(sandboxDir: string): any[] {
  try {
    return JSON.parse(fs.readFileSync(path.join(sandboxDir, STORE_WRITE_LOG), 'utf8'));
  } catch {
    return [];
  }
}

function entriesFor(sandboxDir: string, key: string): any[] {
  return readSidecar(sandboxDir).filter((entry) => entry.key === key);
}

/** Wait until the sidecar shows an entry matching `pred`, or time out. */
async function untilSidecarHas(
  sandboxDir: string,
  pred: (entry: any) => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (readSidecar(sandboxDir).some(pred)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

afterAll(() => {
  if (ORIGINAL_ASSISTANT_HOME === undefined) delete process.env.ASSISTANT_HOME;
  else process.env.ASSISTANT_HOME = ORIGINAL_ASSISTANT_HOME;
  if (ORIGINAL_ARTIFACTS_URL === undefined) delete process.env.ARTIFACTS_URL;
  else process.env.ARTIFACTS_URL = ORIGINAL_ARTIFACTS_URL;
  if (ORIGINAL_SANDBOX_DIR === undefined) delete process.env.STAGE7_SANDBOX_DIR;
  else process.env.STAGE7_SANDBOX_DIR = ORIGINAL_SANDBOX_DIR;
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

describe('write outcomes recorded after the attempt (no artifacts service)', () => {
  beforeEach(() => {
    delete process.env.ARTIFACTS_URL;
  });

  it('records ok:true for a write that landed', () => {
    const home = newHome();
    const sandboxDir = newSandbox();

    const ctx = runtime.createRuntimeContext({});
    ctx.store.save('outcomes/tickets', [{ id: 't1', title: 'First' }]);

    const entries = entriesFor(sandboxDir, 'outcomes/tickets');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ key: 'outcomes/tickets', operation: 'created', ok: true });
    // The write really did land (a collection save stamps its records).
    expect(
      JSON.parse(fs.readFileSync(path.join(home, 'outcomes/tickets.json'), 'utf8')),
    ).toEqual([
      expect.objectContaining({ id: 't1', title: 'First' }),
    ]);
  });

  it('records ok:false with the reason when the local write fails', () => {
    const home = newHome();
    const sandboxDir = newSandbox();

    // The primary (domain-dir) store becomes unwritable: the save used to be
    // swallowed with "best effort" and the log claimed a create happened.
    fs.chmodSync(home, 0o555);
    try {
      const ctx = runtime.createRuntimeContext({});
      ctx.store.save('outcomes/locked', [{ id: 't1' }]);

      const entries = entriesFor(sandboxDir, 'outcomes/locked');
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ key: 'outcomes/locked', operation: 'created', ok: false });
      expect(String(entries[0].error)).toContain('local write failed');
      // And the write really did not land.
      expect(fs.existsSync(path.join(home, 'outcomes/locked.json'))).toBe(false);
    } finally {
      fs.chmodSync(home, 0o755);
    }
  });
});

describe('remote mirror outcomes recorded (flush-on-write)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function stubFetch(respond: () => any): void {
    (global as any).fetch = jest.fn(async () => respond());
  }

  it('keeps ok:true when the mirror lands', async () => {
    newHome();
    const sandboxDir = newSandbox();
    process.env.ARTIFACTS_URL = 'http://artifacts.test';
    stubFetch(() => ({ ok: true, status: 201, json: async () => ({ success: true, persisted: true }) }));

    const ctx = runtime.createRuntimeContext({});
    ctx.store.save('mirror/tickets', [{ id: 't1' }]);
    await untilSidecarHas(sandboxDir, (e) => e.key === 'mirror/tickets');

    const entries = entriesFor(sandboxDir, 'mirror/tickets');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ key: 'mirror/tickets', operation: 'created', ok: true });
    // The mirror success never downgrades the entry, and it never invents an
    // error either: any `error` here can only be the known global-store sync
    // note for path-shaped keys (the primary write landed, so ok stays true).
    if (entries[0].error !== undefined) {
      expect(String(entries[0].error)).toContain('global store sync failed');
    }
  });

  it('records ok:false when the artifacts service is unreachable', async () => {
    newHome();
    const sandboxDir = newSandbox();
    // Connection refused: the fire-and-forget POST used to drop this result
    // entirely, so a run could exit claiming a write Mongo never received.
    process.env.ARTIFACTS_URL = 'http://127.0.0.1:9';

    const ctx = runtime.createRuntimeContext({});
    ctx.store.save('mirror/lost', [{ id: 't1' }]);
    await untilSidecarHas(sandboxDir, (e) => e.key === 'mirror/lost' && e.ok === false);

    const entries = entriesFor(sandboxDir, 'mirror/lost');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ key: 'mirror/lost', operation: 'created', ok: false });
    expect(String(entries[0].error)).toMatch(/remote mirror/);
  });

  it('records ok:false when the mirror answers but does not persist', async () => {
    newHome();
    const sandboxDir = newSandbox();
    process.env.ARTIFACTS_URL = 'http://artifacts.test';
    // The skill-store API's own persisted flag: mirrored locally, not in Mongo.
    stubFetch(() => ({ ok: true, status: 201, json: async () => ({ success: true, persisted: false }) }));

    const ctx = runtime.createRuntimeContext({});
    ctx.store.save('mirror/unpersisted', [{ id: 't1' }]);
    await untilSidecarHas(sandboxDir, (e) => e.key === 'mirror/unpersisted' && e.ok === false);

    const entries = entriesFor(sandboxDir, 'mirror/unpersisted');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ key: 'mirror/unpersisted', operation: 'created', ok: false });
    expect(String(entries[0].error)).toContain('not persisted');
  });

  it('never upgrades a local failure to ok:true when the mirror succeeds', async () => {
    const home = newHome();
    const sandboxDir = newSandbox();
    process.env.ARTIFACTS_URL = 'http://artifacts.test';
    stubFetch(() => ({ ok: true, status: 201, json: async () => ({ success: true, persisted: true }) }));

    fs.chmodSync(home, 0o555);
    try {
      const ctx = runtime.createRuntimeContext({});
      ctx.store.save('mirror/local-lost', [{ id: 't1' }]);
      await untilSidecarHas(sandboxDir, (e) => e.key === 'mirror/local-lost');

      const entries = entriesFor(sandboxDir, 'mirror/local-lost');
      expect(entries).toHaveLength(1);
      expect(entries[0].ok).toBe(false);
      expect(String(entries[0].error)).toContain('local write failed');
    } finally {
      fs.chmodSync(home, 0o755);
    }
  });
});

describe('failed runs keep their write records', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('cleanupAndResolve hands a failed run’s log back with outcomes intact', async () => {
    delete process.env.ARTIFACTS_URL;
    newHome();
    // Drive the real executor: the skill writes, then fails. The sidecar was
    // dropped on failure before D4, so the record showed nothing about the
    // write that landed — or the one that did not.
    const { CodeExecutor } = await import('../src/executors/CodeExecutor');
    const result = await new CodeExecutor().execute({
      language: 'javascript',
      timeoutMs: 15_000,
      input: {},
      code: `
        const runtime = require('./stage7-runtime');
        const ctx = runtime.createRuntimeContext({});
        ctx.store.save('failed-run/tickets', [{ id: 't1' }]);
        process.exit(1);
      `,
    });

    expect(result.success).toBe(false);
    const writes = result.storeWrites ?? [];
    const entry = writes.find((w) => w.key === 'failed-run/tickets');
    expect(entry).toBeDefined();
    expect(entry).toMatchObject({ operation: 'created', ok: true });
  });
});
