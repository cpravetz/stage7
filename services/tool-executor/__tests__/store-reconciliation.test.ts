/**
 * Store reconciliation and conflict handling (audit 2, findings F1/F2/F3/F6).
 *
 * Three layers have to agree for a concurrent run's data to survive:
 *
 *   runtime  (adk/shared/stage7-runtime.js) — sync local read, reconciled array
 *            saves, best-effort remote mirror, and the mirror-repair path that
 *            heals a diverged local copy;
 *   skill-store API semantics (services/skillStoreRecords.ts
 *            `reconcileCollection`) — the remote conflict rule the mirror
 *            posts against;
 *   skills   — the career listings store shape, the template manager's update
 *            path, and the finance skill's persistence.
 *
 * The runtime tests drive the runtime the way a skill loads it (plain
 * CommonJS require), with a fake fetch speaking the skill-store API contract
 * whose reconcile step is the REAL `reconcileCollection`, so the runtime and
 * the remote rule are exercised against each other rather than against a
 * transcription. The skill-level tests run the real skills through the
 * ToolExecutor (child processes, like advisor-upstream-resume.test.ts) with
 * declarative stubs for the upstream tools.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const runtime = require('../src/adk/shared/stage7-runtime.js') as {
  createRuntimeContext: (opts?: Record<string, unknown>) => any;
};

import { reconcileCollection } from '../src/services/skillStoreRecords';
import { RESUME_TEMPLATE_MANAGER } from '../src/assistants/career';
import { JOB_DISCOVERY_FIT_RANKING } from '../src/assistants/career/skills/career-job-discovery-fit-ranking';
import { financeModelingAnalysisSkill } from '../src/assistants/finance/skills/finance-modeling-analysis';
import { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } from '../src/data/skills/code-skill-factory';
import { ToolExecutor } from '../src/services/ToolExecutor';
import { Tool } from '../src/types';

/* --------------------------------------------------------------- helpers -- */

/** Content hash that ignores the bookkeeping fields a write stamps. */
function hashOf(doc: Record<string, unknown>): string {
  const copy: Record<string, unknown> = {};
  for (const k of Object.keys(doc)) {
    if (k === '_rev' || k === '_updatedAt') continue;
    copy[k] = doc[k];
  }
  return createHash('sha256').update(JSON.stringify(copy)).digest('hex').slice(0, 16);
}

/** A `_rev` in the shape `stampForWrite` produces, with a controlled write time. */
function revFor(doc: Record<string, unknown>, atMs: number): string {
  return `1-${hashOf(doc)}-${atMs.toString(36)}-aaaaaaaa`;
}

/**
 * Fake fetch speaking the skill-store API contract over an in-memory map,
 * with the real `reconcileCollection` on the write path. Flip the map's
 * `forceConflict` entry (a WeakMap side table) to simulate a remote that
 * refuses every write with 409.
 */
function installFakeRemote(map: Map<string, unknown>) {
  const originalFetch = global.fetch;
  global.fetch = (async (url: any, init: any = {}) => {
    const u = String(url);
    if (!u.includes('/api/skill-store/')) return { ok: false, status: 404, json: async () => null };
    // Path shape: /api/skill-store/<owner-segment>/<key…> — drop the owner
    // segment so tests can look keys up the way handlers pass them.
    const rest = u.split('/api/skill-store/')[1];
    const key = decodeURIComponent(rest.slice(rest.indexOf('/') + 1));
    const method = init.method || 'GET';
    if (method === 'GET') {
      if (!map.has(key)) return { ok: false, status: 404, json: async () => null };
      return { ok: true, status: 200, json: async () => ({ success: true, data: map.get(key) }) };
    }
    if (method === 'POST') {
      const body = JSON.parse(init.body);
      if (optsForceConflict.get(map)) {
        return { ok: false, status: 409, json: async () => ({}) };
      }
      const result = reconcileCollection('assistant', body.data, map.has(key) ? map.get(key) : null);
      if (result.conflict) {
        return { ok: false, status: 409, json: async () => ({ success: false, conflict: result.conflict }) };
      }
      map.set(key, result.records);
      return { ok: true, status: 201, json: async () => ({ success: true, persisted: true }) };
    }
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  }) as typeof fetch;
  return () => {
    global.fetch = originalFetch;
  };
}

const optsForceConflict = new WeakMap<Map<string, unknown>, boolean>();

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function until(read: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!read()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the store to settle');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * The plugin output can carry the handler's result JSON followed by a second
 * serialized echo of the same envelope; parse the first object only.
 */
function parseFirstJson(raw: string): any {
  const start = raw.indexOf('{');
  if (start < 0) throw new Error('no JSON object in executor output');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return JSON.parse(raw.slice(start, i + 1));
    }
  }
  throw new Error('unbalanced JSON in executor output');
}

/**
 * The finance skill's figures are operator config: configSchema-declared keys
 * are deliberately not readable from per-run input (ToolConfigResolver), so
 * the tests attach them the way an operator deployment would.
 */
function financeSkillWithConfig(): Tool {
  return {
    ...financeModelingAnalysisSkill,
    externalConfig: { dataSource: 'test-ledger', revenue: 100, costs: 60 },
  } as Tool;
}

/* ------------------------------------------------------------------ env -- */

const ORIGINAL_ASSISTANT_HOME = process.env.ASSISTANT_HOME;
const ORIGINAL_ARTIFACTS_URL = process.env.ARTIFACTS_URL;
const ORIGINAL_EXECUTOR_URL = process.env.TOOL_EXECUTOR_URL;
const ORIGINAL_SANDBOX_DIR = process.env.STAGE7_SANDBOX_DIR;
const ORIGINAL_GLOBAL_STORE_DIR = process.env.STAGE7_GLOBAL_STORE_DIR;
const tmpDirs: string[] = [];

/**
 * A real, reachable skill-store sink for tests that drive the executor's
 * child process: the child is a separate process, so in-process `fetch` stubs
 * never apply to its mirror calls — before the honest-output fix those runs
 * were silently degraded (mirror unreachable) while their payloads still
 * claimed success. POSTs are accepted; reads 404 (fresh store per test via
 * `freshEnv`).
 */
let mirrorSink: http.Server | null = null;
let mirrorSinkBase = '';
function startMirrorSink(): Promise<void> {
  return new Promise((resolve) => {
    mirrorSink = http.createServer((req, res) => {
      if (req.method === 'POST' && (req.url || '').startsWith('/api/skill-store/')) {
        res.statusCode = 201;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ success: true, persisted: true }));
        return;
      }
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ success: false }));
    });
    mirrorSink.listen(0, '127.0.0.1', () => {
      const address = mirrorSink?.address() as { port: number };
      mirrorSinkBase = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
}

beforeAll(async () => {
  await startMirrorSink();
});

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function freshEnv(): { home: string; sandbox: string } {
  const home = tmpDir('store-reconcile-home-');
  const sandbox = tmpDir('store-reconcile-sandbox-');
  process.env.ASSISTANT_HOME = home;
  process.env.STAGE7_SANDBOX_DIR = sandbox;
  // The global store's default (/tmp/stage7-store) is shared across runs AND
  // across tests — a record saved by one test's run would leak into the
  // next test's loads through its per-user segment. Point it at the fresh
  // sandbox too.
  process.env.STAGE7_GLOBAL_STORE_DIR = sandbox;
  process.env.TOOL_EXECUTOR_URL = 'http://executor.test';
  delete process.env.ARTIFACTS_URL;
  return { home, sandbox };
}

afterAll(() => {
  mirrorSink?.close();
  if (ORIGINAL_ASSISTANT_HOME === undefined) delete process.env.ASSISTANT_HOME;
  else process.env.ASSISTANT_HOME = ORIGINAL_ASSISTANT_HOME;
  if (ORIGINAL_ARTIFACTS_URL === undefined) delete process.env.ARTIFACTS_URL;
  else process.env.ARTIFACTS_URL = ORIGINAL_ARTIFACTS_URL;
  if (ORIGINAL_EXECUTOR_URL === undefined) delete process.env.TOOL_EXECUTOR_URL;
  else process.env.TOOL_EXECUTOR_URL = ORIGINAL_EXECUTOR_URL;
  if (ORIGINAL_SANDBOX_DIR === undefined) delete process.env.STAGE7_SANDBOX_DIR;
  else process.env.STAGE7_SANDBOX_DIR = ORIGINAL_SANDBOX_DIR;
  if (ORIGINAL_GLOBAL_STORE_DIR === undefined) delete process.env.STAGE7_GLOBAL_STORE_DIR;
  else process.env.STAGE7_GLOBAL_STORE_DIR = ORIGINAL_GLOBAL_STORE_DIR;
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

/* ------------------------------------------------------------------ F1 -- */

describe('mirror repair (audit 2 F1)', () => {
  it('a normal modifying save mirrors successfully instead of 409ing', async () => {
    freshEnv();
    const remote = new Map<string, unknown>();
    const restore = installFakeRemote(remote);
    try {
      const ctx = runtime.createRuntimeContext({});
      ctx.store.save('widgets', [{ id: 'w1', value: 'v1' }]);
      await until(() => remote.has('widgets'));

      // The next run loads, modifies, saves. Before the write-time conflict
      // rule, the fresh stamp the save produced never matched the stored
      // `_rev`, so the mirror 409'd and the copies diverged permanently.
      const loaded = ctx.store.load('widgets', []);
      (loaded[0] as any).value = 'v2';
      ctx.store.save('widgets', loaded);

      await until(() => {
        const stored = remote.get('widgets') as any[] | undefined;
        return !!stored && stored[0].value === 'v2';
      });
      // And the write log says the mirror landed.
      const sidecar = JSON.parse(
        fs.readFileSync(path.join(process.env.STAGE7_SANDBOX_DIR!, '.stage7-store-writes.json'), 'utf8'),
      ) as any[];
      const last = sidecar.filter((e) => e.key === 'widgets').pop();
      expect(last.ok).toBe(true);
    } finally {
      restore();
    }
  });

  it('a stale carried record still conflicts instead of clobbering the remote', async () => {
    freshEnv();
    const remote = new Map<string, unknown>();
    const restore = installFakeRemote(remote);
    try {
      const ctx = runtime.createRuntimeContext({});
      ctx.store.save('widgets', [
        { id: 'w1', value: 'v1' },
        { id: 'w2', value: 'v2' },
      ]);
      await until(() => remote.has('widgets'));

      // Another run (on another machine) advanced w2 remotely: same id, newer
      // content, newer `_rev`. The local copy is now stale for w2, and this
      // run cannot know it.
      const remoteList = (remote.get('widgets') as any[]).slice();
      const newerW2 = { id: 'w2', value: 'v2-remote' };
      remote.set('widgets', [
        remoteList.find((r) => r.id === 'w1'),
        { ...newerW2, _rev: revFor(newerW2, Date.now()) },
      ]);

      // This run modifies only w1 and saves the whole array — w2 is carried.
      const loaded = ctx.store.load('widgets', []);
      const carried = loaded.find((r: any) => r.id === 'w2');
      (loaded.find((r: any) => r.id === 'w1') as any).value = 'v1-local';
      ctx.store.save('widgets', loaded);

      await until(() => {
        const sidecar = path.join(process.env.STAGE7_SANDBOX_DIR!, '.stage7-store-writes.json');
        const entries = JSON.parse(fs.readFileSync(sidecar, 'utf8')) as any[];
        return entries.filter((e) => e.key === 'widgets').length >= 2;
      });
      // The carried record's read `_rev` predates the remote's — a real
      // conflict, reported, with the remote copy intact.
      const stored = remote.get('widgets') as any[];
      expect(stored.find((r) => r.id === 'w2').value).toBe('v2-remote');
      expect(carried.value).toBe('v2');
    } finally {
      restore();
    }
  });

  it('a load repairs a diverged mirror: remote-newer wins, local-only records survive and are pushed back', async () => {
    const { home } = freshEnv();
    const remote = new Map<string, unknown>();
    const restore = installFakeRemote(remote);
    try {
      // Local holds a stale copy of r1 (older write) plus a record the remote
      // never got because its mirror failed.
      const staleR1 = { id: 'r1', value: 'stale' };
      fs.writeFileSync(
        path.join(home, 'mirror-test.json'),
        JSON.stringify([
          { ...staleR1, _rev: revFor(staleR1, Date.now() - 60000) },
          { id: 'r2-local-only', value: 'mine', _rev: revFor({ id: 'r2' }, Date.now() - 30000) },
        ]),
      );
      // The remote holds the newer r1.
      const newerR1 = { id: 'r1', value: 'fresh' };
      remote.set('mirror-test', [{ ...newerR1, _rev: revFor(newerR1, Date.now()) }]);

      const ctx = runtime.createRuntimeContext({});
      ctx.store.load('mirror-test', []);

      // The repair is fire-and-forget: wait for the local file to carry the
      // union both sides should agree on.
      await until(() => {
        const merged = readJson(path.join(home, 'mirror-test.json')) as any[];
        return merged.some((r) => r.id === 'r1' && r.value === 'fresh');
      });
      const merged = readJson(path.join(home, 'mirror-test.json')) as any[];
      // Remote-newer won for r1…
      expect(merged.find((r) => r.id === 'r1').value).toBe('fresh');
      // …the local-only record survived…
      expect(merged.some((r) => r.id === 'r2-local-only')).toBe(true);
      // …and was pushed back so the remote copy converges too.
      await until(() => {
        const stored = remote.get('mirror-test') as any[];
        return stored.some((r) => r.id === 'r2-local-only');
      });
    } finally {
      restore();
    }
  });

  it('a load repairs a diverged mirror the other way: local-ahead is preserved', async () => {
    const { home } = freshEnv();
    const remote = new Map<string, unknown>();
    const restore = installFakeRemote(remote);
    try {
      // Local wrote a record whose mirror failed; its `_rev` is newer than the
      // remote's stale copy of the same id.
      const localAhead = { id: 'r1', value: 'local-newer' };
      const staleRemote = { id: 'r1', value: 'remote-stale' };
      fs.writeFileSync(
        path.join(home, 'mirror-test.json'),
        JSON.stringify([{ ...localAhead, _rev: revFor(localAhead, Date.now()) }]),
      );
      remote.set('mirror-test', [{ ...staleRemote, _rev: revFor(staleRemote, Date.now() - 60000) }]);

      const ctx = runtime.createRuntimeContext({});
      // The repair is kicked by a load; poll for the healed file.
      ctx.store.load('mirror-test', []);
      await until(() => {
        const merged = readJson(path.join(home, 'mirror-test.json')) as any[];
        return merged.length > 0 && merged[0].value === 'local-newer';
      });
      // And the repair pushed the local-ahead record back instead of clobbering it.
      await until(() => {
        const stored = remote.get('mirror-test') as any[];
        return stored.some((r) => r.id === 'r1' && r.value === 'local-newer');
      });
    } finally {
      restore();
    }
  });

  it('a mirror 409 kicks the repair immediately instead of waiting for the next load', async () => {
    const { home } = freshEnv();
    const remote = new Map<string, unknown>();
    optsForceConflict.set(remote, true);
    const restore = installFakeRemote(remote);
    try {
      // Local has diverged from a remote the fake refuses writes to.
      const local = { id: 'r1', value: 'local' };
      fs.writeFileSync(
        path.join(home, 'mirror-test.json'),
        JSON.stringify([{ ...local, _rev: revFor(local, Date.now() - 60000) }]),
      );
      const remoteNewer = { id: 'r1', value: 'remote-fresh' };
      remote.set('mirror-test', [{ ...remoteNewer, _rev: revFor(remoteNewer, Date.now()) }]);

      const ctx = runtime.createRuntimeContext({});
      // A save mirrors, gets 409, and the hook repairs the local file from
      // the remote's newer copy.
      ctx.store.save('mirror-test', [{ id: 'r1', value: 'local-2' }]);
      await until(() => {
        const merged = readJson(path.join(home, 'mirror-test.json')) as any[];
        return merged.some((r) => r.id === 'r1' && r.value === 'remote-fresh');
      });
    } finally {
      optsForceConflict.delete(remote);
      restore();
    }
  });
});

/* ------------------------------------------------------------------ F2 -- */

describe('listings store shape (audit 2 F2)', () => {
  it('two concurrent saves of listings/default both survive', async () => {
    freshEnv();
    const remote = new Map<string, unknown>();
    const restore = installFakeRemote(remote);
    try {
      const discoveryRun = runtime.createRuntimeContext({});
      const rankingRun = runtime.createRuntimeContext({});
      discoveryRun.store.save('listings/default', [{ id: 'job_a', title: 'A' }]);
      rankingRun.store.save('listings/default', [{ id: 'job_b', title: 'B' }]);

      const reader = runtime.createRuntimeContext({});
      const listings = reader.store.load('listings/default', []);
      const ids = (listings as any[]).map((l) => l.id).sort();
      // The old envelope write replaced the file wholesale: one run's records
      // silently vanished. Reconciled arrays merge by id.
      expect(ids).toEqual(['job_a', 'job_b']);
    } finally {
      restore();
    }
  });

  it('a writer converts an old object envelope read-through instead of dropping its records', async () => {
    const { home } = freshEnv();
    const remote = new Map<string, unknown>();
    const restore = installFakeRemote(remote);
    try {
      // The pre-F2 envelope discovery used to write.
      fs.mkdirSync(path.join(home, 'listings'), { recursive: true });
      fs.writeFileSync(
        path.join(home, 'listings', 'default.json'),
        JSON.stringify({
          listings: [
            { id: 'old_1', title: 'Old One', company: 'Acme' },
            { id: 'old_2', title: 'Old Two', company: 'Acme' },
          ],
          total: 2,
          byBoard: [{ board: 'greenhouse', status: 'ok', count: 2 }],
          failures: [],
          generatedAt: '2026-01-01T00:00:00.000Z',
        }),
      );

      const ctx = runtime.createRuntimeContext({});
      // A run ranking fresh listings on top of the old store — the merge the
      // fit-ranking handler does.
      const parsed = ctx.store.load('listings/default', null);
      const existing = Array.isArray(parsed)
        ? parsed
        : parsed && Array.isArray(parsed.listings)
          ? parsed.listings
          : [];
      const merged = existing.slice();
      for (const r of [{ id: 'new_1', title: 'New One' }]) {
        if (!merged.some((m: any) => m.id === r.id)) merged.push(r);
      }
      ctx.store.save('listings/default', merged);

      const stored = readJson(path.join(home, 'listings', 'default.json'));
      expect(Array.isArray(stored)).toBe(true);
      const ids = stored.map((l: any) => l.id).sort();
      expect(ids).toEqual(['new_1', 'old_1', 'old_2']);
    } finally {
      restore();
    }
  });

  it('the fit-ranking run persists listings as an array and the ledger beside it', async () => {
    const { home } = freshEnv();
    // The child process mirrors over real HTTP (in-process fetch stubs do not
    // apply to it), so point the mirror base at the reachable sink.
    process.env.TOOL_EXECUTOR_URL = mirrorSinkBase;
    {
      const stubDiscovery = createDeclarativeCodeSkill({
        id: 'career-job-discovery',
        name: 'Job Discovery (stub)',
        description: 'Test stub: returns one fixed listing',
        inputSchema: createSchemaRecord({ queries: SchemaProps.stringArray() }),
        outputSchema: createSchemaRecord({
          success: SchemaProps.boolean(),
          data: SchemaProps.object({ listings: SchemaProps.objectArray(SchemaProps.object({})) }),
        }),
        handler: async function handler() {
          return {
            success: true,
            status: 'ok',
            error: null,
            data: {
              listings: [{ id: 'job_1', title: 'Engineer', company: 'Acme', applyUrl: 'https://x/1' }],
              byBoard: [{ board: 'greenhouse', status: 'ok', count: 1 }],
              failures: [],
              failureCount: 0,
            },
          };
        },
      });
      const stubRank = createDeclarativeCodeSkill({
        id: 'career-rank',
        name: 'Rank Opportunities (stub)',
        description: 'Test stub: ranks whatever listings it is given',
        inputSchema: createSchemaRecord({ items: SchemaProps.objectArray(SchemaProps.object({})) }),
        outputSchema: createSchemaRecord({
          success: SchemaProps.boolean(),
          data: SchemaProps.object({ ranked: SchemaProps.objectArray(SchemaProps.object({})) }),
        }),
        handler: async function handler(input) {
          const items = (input as { items?: unknown[] }).items || [];
          return { success: true, data: { ranked: items, droppedOffTarget: [], roleQueries: ['Engineer'] } };
        },
      });
      const registry = new Map<string, Tool>([
        [JOB_DISCOVERY_FIT_RANKING.id, JOB_DISCOVERY_FIT_RANKING],
        [stubDiscovery.id, stubDiscovery],
        [stubRank.id, stubRank],
      ]);
      const executor = new ToolExecutor(registry);
      const exec = await executor.execute(JOB_DISCOVERY_FIT_RANKING, { jobTitles: ['Engineer'] } as any);
      const output = exec.output as { output?: string } | undefined;
      const result = typeof output?.output === 'string' ? JSON.parse(output.output) : {};

      expect(result.success).not.toBe(false);
      expect(String(result.error || '')).toBe('');

      // The whole listings list under the canonical key, as a reconciled array —
      // not the object envelope whose wholesale rewrite dropped concurrent runs.
      const stored = readJson(path.join(home, 'listings', 'default.json'));
      expect(Array.isArray(stored)).toBe(true);
      expect(stored[0]).toMatchObject({ id: 'job_1' });

      // Run provenance (boards hit, failures) lives in its own store, so a
      // listing record never has to carry it.
      const ledger = readJson(path.join(home, 'listings', 'discovery-ledger.json'));
      expect(ledger.byBoard).toEqual([{ board: 'greenhouse', status: 'ok', count: 1 }]);
      expect(ledger.ranked).toBe(1);
      expect(typeof ledger.generatedAt).toBe('string');
    }
  });
});

/* ------------------------------------------------------------------ F3 -- */

describe('template manager update path (audit 2 F3)', () => {
  it('an update bumps the version, keeps the content fresh, and leaves a `_rev` in place', async () => {
    const { home } = freshEnv();
    // The child process mirrors over real HTTP (in-process fetch stubs do not
    // apply to it), so point the mirror base at the reachable sink.
    process.env.TOOL_EXECUTOR_URL = mirrorSinkBase;
    {
      const registry = new Map<string, Tool>([[RESUME_TEMPLATE_MANAGER.id, RESUME_TEMPLATE_MANAGER]]);
      const executor = new ToolExecutor(registry);

      const createExec = await executor.execute(RESUME_TEMPLATE_MANAGER, {
        save: true,
        name: 'My Resume',
        content: 'Hello {{name}}',
      } as any);
      const created = JSON.parse((createExec.output as { output?: string }).output || '{}');
      expect(created.success).toBe(true);

      const updateExec = await executor.execute(RESUME_TEMPLATE_MANAGER, {
        save: true,
        id: 'my-resume',
        name: 'My Resume',
        content: 'Updated {{name}} {{email}}',
      } as any);
      const updated = JSON.parse((updateExec.output as { output?: string }).output || '{}');
      expect(updated.success).toBe(true);
      expect(updated.data.template.version).toBe(2);

      // The record the update rebuilt carries a `_rev` (the read one, until
      // the runtime re-stamps it for the changed content): without it the
      // reconcile has nothing to check and a concurrent edit is overwritten
      // silently. The conflict path itself is proven by the runtime tests
      // above — a carried stale `_rev` conflicts instead of clobbering.
      const stored = readJson(path.join(home, 'templates.json')) as any[];
      expect(stored).toHaveLength(1);
      const record = stored.find((t) => t.id === 'my-resume');
      expect(record.content).toBe('Updated {{name}} {{email}}');
      expect(record.version).toBe(2);
      expect(typeof record._rev).toBe('string');
    }
  });
});

/* ------------------------------------------------------------------ F6 -- */

describe('finance modeling persistence (audit 2 F6)', () => {
  it('a run persists models as a reconciled array and reports success', async () => {
    const { home } = freshEnv();
    {
      const skill = financeSkillWithConfig();
      const registry = new Map<string, Tool>([[skill.id, skill]]);
      const executor = new ToolExecutor(registry);
      const exec = await executor.execute(skill, {} as any);
      const result = parseFirstJson(((exec.output as any).output as string) || '{}');
      expect(result.success).toBe(true);

      // The reconciled models array — the old envelope write replaced the
      // file wholesale with no conflict protection.
      const stored = readJson(path.join(home, 'models.json'));
      expect(Array.isArray(stored)).toBe(true);
      expect(stored).toHaveLength(1);
      expect(String(stored[0].id)).toMatch(/^fm_/);
    }
  });

  it('a store still holding the old envelope converts read-through instead of erroring', async () => {
    const { home } = freshEnv();
    {
      fs.writeFileSync(
        path.join(home, 'models.json'),
        JSON.stringify({
          models: [{ id: 'fm_old', createdAt: '2026-01-01T00:00:00.000Z', model: { summary: { npv: 1 } } }],
          lastUpdated: '2026-01-01T00:00:00.000Z',
        }),
      );
      const skill = financeSkillWithConfig();
      const registry = new Map<string, Tool>([[skill.id, skill]]);
      const executor = new ToolExecutor(registry);
      const exec = await executor.execute(skill, {} as any);
      const result = parseFirstJson(((exec.output as any).output as string) || '{}');
      expect(result.success).toBe(true);

      const stored = readJson(path.join(home, 'models.json'));
      expect(Array.isArray(stored)).toBe(true);
      const ids = stored.map((m: any) => String(m.id)).sort();
      expect(ids).toHaveLength(2);
      expect(ids).toContain('fm_old');
    }
  });

  it('a conflict throws out of save, and an unwritable store lands as an honest ok:false write', async () => {
    // The skill-level guards are structural: finance's save call is no longer
    // wrapped in an empty catch, so whatever save does propagates. These are
    // the two runtime behaviors a conflict and a failed write produce:
    const { home, sandbox } = freshEnv();
    const ctx = runtime.createRuntimeContext({});

    // 1) A save whose carried `_rev` is stale against the local copy throws
    //    StoreConflictError instead of clobbering (§4.3: the failure routes
    //    to the escalation card).
    const stored = { id: 'm1', value: 'current' };
    ctx.store.save('models', [stored]);
    const stale = { id: 'm1', value: 'stale', _rev: revFor({ id: 'm1', value: 'older' }, Date.now() - 60000) };
    let thrown: unknown = null;
    try {
      ctx.store.save('models', [stale]);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).not.toBeNull();
    expect((thrown as Error).name).toBe('StoreConflictError');
    expect((thrown as Error).message).toContain('Store conflict');
    // The stored record survived untouched.
    expect((ctx.store.load('models', []) as any[])[0].value).toBe('current');

    // 2) A write that cannot land is recorded honestly in the write log —
    //    never a silent "saved".
    fs.mkdirSync(path.join(home, 'unwritable.json'));
    ctx.store.save('unwritable', [{ id: 'u1' }]);
    const sidecar = JSON.parse(
      fs.readFileSync(path.join(sandbox, '.stage7-store-writes.json'), 'utf8'),
    ) as any[];
    const entry = sidecar.filter((e) => e.key === 'unwritable').pop();
    expect(entry).toBeDefined();
    expect(entry.ok).toBe(false);
  });
});
