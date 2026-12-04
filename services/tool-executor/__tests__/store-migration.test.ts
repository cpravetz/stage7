/**
 * Read-through store migration (OD-24 D2).
 *
 * Career listings and profiles used to be scattered across per-skill keys
 * (`listPath`, bare `profilePath`, `profilePath/<id>`); every writer and reader
 * now converges on `listings/default` and `profiles/<profileId>`. Migration is
 * read-through: a read of a canonical key whose store is empty copies the first
 * legacy key that has data before returning it, so an upgrade never hides or
 * drops existing records. Saves always write canonical.
 *
 * These tests drive the real sandbox runtime (`stage7-runtime.js`, plain
 * CommonJS, loaded the way a skill loads it) against file fixtures and a mocked
 * artifacts service, and assert on what a handler would see.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

// The shared collection store must be a fresh directory for this suite: the
// runtime captures STAGE7_GLOBAL_STORE_DIR once at load, and a leftover
// /tmp/stage7-store from an earlier run would feed stale records into every
// load (the leak this suite must not inherit — OD-25 D5 fix 1 scopes that
// store per user, so the tests' ownerless segment is `users/_system`).
const GLOBAL_STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-migration-global-'));
process.env.STAGE7_GLOBAL_STORE_DIR = GLOBAL_STORE_DIR;

// The sandbox runtime is plain CommonJS and is loaded the way a skill loads it.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const runtime = require('../src/adk/shared/stage7-runtime.js') as {
  createRuntimeContext: (opts?: Record<string, unknown>) => any;
};

const tmpDirs: string[] = [GLOBAL_STORE_DIR];
const ORIGINAL_ASSISTANT_HOME = process.env.ASSISTANT_HOME;
const ORIGINAL_ARTIFACTS_URL = process.env.ARTIFACTS_URL;
const ORIGINAL_GLOBAL_STORE_DIR = process.env.STAGE7_GLOBAL_STORE_DIR;

function newHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-migration-home-'));
  tmpDirs.push(dir);
  process.env.ASSISTANT_HOME = dir;
  // No artifacts service: remote calls in the file-based tests must no-op.
  delete process.env.ARTIFACTS_URL;
  return dir;
}

function homeFile(home: string, key: string): string {
  return path.join(home, `${key}.json`);
}

function writeStore(home: string, key: string, data: unknown): void {
  fs.mkdirSync(path.dirname(homeFile(home, key)), { recursive: true });
  fs.writeFileSync(homeFile(home, key), JSON.stringify(data, null, 2), 'utf8');
}

function readStore(home: string, key: string): any {
  try {
    return JSON.parse(fs.readFileSync(homeFile(home, key), 'utf8'));
  } catch {
    return undefined;
  }
}

// The runtime also mirrors every key into the suite's global collection store
// (a fresh tmpdir, set above), scoped per user (OD-25 D5 fix 1). These tests
// run ownerless, so their segment is `users/_system`; the retirement tests
// must start from a clean slate in both locations.
function globalStoreFile(key: string): string {
  return path.join(GLOBAL_STORE_DIR, 'users', '_system', `${key}.json`);
}

beforeEach(() => {
  // The global root is shared by every test in this file (one runtime module,
  // one captured dir). A previous test's mirrored canonical copy must not
  // count as this test's pre-existing store, or migration is skipped and
  // reconciles merge against the wrong baseline.
  try {
    fs.rmSync(path.join(GLOBAL_STORE_DIR, 'users'), { recursive: true, force: true });
  } catch {
    // best effort
  }
});

function removeGlobalStore(key: string): void {
  for (const file of [
    path.join(GLOBAL_STORE_DIR, `${key}.json`),
    globalStoreFile(key),
    path.join(GLOBAL_STORE_DIR, 'users', '_legacy', `${key}.json`),
  ]) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // best effort
    }
  }
}

afterAll(() => {
  if (ORIGINAL_ASSISTANT_HOME === undefined) delete process.env.ASSISTANT_HOME;
  else process.env.ASSISTANT_HOME = ORIGINAL_ASSISTANT_HOME;
  if (ORIGINAL_ARTIFACTS_URL === undefined) delete process.env.ARTIFACTS_URL;
  else process.env.ARTIFACTS_URL = ORIGINAL_ARTIFACTS_URL;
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

describe('read-through migration of legacy career store keys (local files)', () => {
  it('migrates listPath into listings/default on first read and returns the legacy data', () => {
    const home = newHome();
    const legacy = {
      listings: [
        { id: 'job_1', title: 'Engineer I', company: 'Legacy Co' },
        { id: 'job_2', title: 'Engineer II', company: 'Legacy Co' },
      ],
      total: 2,
    };
    writeStore(home, 'listPath', legacy);

    const ctx = runtime.createRuntimeContext({});
    const loaded = ctx.store.load('listings/default', []);

    // Zero data loss: every legacy record comes back through the canonical key.
    expect(loaded.listings.map((l: any) => l.id)).toEqual(['job_1', 'job_2']);
    // The copy landed on the canonical key, so later reads no longer need legacy.
    const canonical = readStore(home, 'listings/default');
    expect(canonical.listings).toHaveLength(2);
  });

  it('migrates profilePath/<id> into profiles/<id> for a named profile', () => {
    const home = newHome();
    writeStore(home, 'profilePath/engineer', { id: 'engineer', targetTitles: ['EM'] });

    const ctx = runtime.createRuntimeContext({});
    const loaded = ctx.store.load('profiles/engineer', {});
    expect(loaded.targetTitles).toEqual(['EM']);
    expect(readStore(home, 'profiles/engineer').id).toBe('engineer');
  });

  it('migrates the bare profilePath store only for profiles/default', () => {
    const home = newHome();
    writeStore(home, 'profilePath', { id: 'legacy-default', targetTitles: ['IC'] });

    const ctx = runtime.createRuntimeContext({});
    expect(ctx.store.load('profiles/default', {}).targetTitles).toEqual(['IC']);
    expect(readStore(home, 'profiles/default').id).toBe('legacy-default');

    // Another profile id has no legacy data to mean: the bare key stays put and
    // the read returns the default.
    const other = newHome();
    writeStore(other, 'profilePath', { id: 'legacy-default' });
    const ctx2 = runtime.createRuntimeContext({});
    expect(ctx2.store.load('profiles/other', {})).toEqual({});
    expect(readStore(other, 'profiles/other')).toBeUndefined();
  });

  it('merges legacy records into a canonical load-then-save (the fit-ranking flow)', () => {
    const home = newHome();
    writeStore(home, 'listPath', {
      listings: [{ id: 'job_1', title: 'Engineer I' }],
      total: 1,
    });

    const ctx = runtime.createRuntimeContext({});
    // The exact sequence the fit-ranking skill runs: load (migration copies the
    // legacy envelope to canonical and returns it), merge, save.
    const existing = ctx.store.load('listings/default', null);
    const merged = (Array.isArray(existing) ? existing : existing.listings).slice();
    merged.push({ id: 'job_2', title: 'Engineer II' });
    ctx.store.save('listings/default', { listings: merged, total: merged.length });

    const canonical = readStore(home, 'listings/default');
    const ids = canonical.listings.map((l: any) => l.id).sort();
    expect(ids).toEqual(['job_1', 'job_2']);
  });

  it('reconciles a legacy collection into an array save even without a prior load', () => {
    const home = newHome();
    // An older bare-array legacy write, reconciled by record id.
    writeStore(home, 'listPath', [{ id: 'job_1', title: 'Engineer I' }]);

    const ctx = runtime.createRuntimeContext({});
    ctx.store.save('listings/default', [{ id: 'job_2', title: 'Engineer II' }]);

    const canonical = readStore(home, 'listings/default');
    const ids = canonical.map((l: any) => l.id).sort();
    expect(ids).toEqual(['job_1', 'job_2']);
  });

  it('leaves an existing canonical store untouched (legacy data never shadows it)', () => {
    const home = newHome();
    writeStore(home, 'listings/default', {
      listings: [{ id: 'job_new', title: 'Current' }],
      total: 1,
    });
    writeStore(home, 'listPath', {
      listings: [{ id: 'job_old', title: 'Stale' }],
      total: 1,
    });

    const ctx = runtime.createRuntimeContext({});
    const loaded = ctx.store.load('listings/default', []);
    expect(loaded.listings.map((l: any) => l.id)).toEqual(['job_new']);
    // The legacy key is left alone: nothing writes to it.
    expect(readStore(home, 'listPath').listings[0].id).toBe('job_old');
  });

  it('does not migrate keys outside the canonical mapping', () => {
    const home = newHome();
    writeStore(home, 'templates', [{ id: 'tpl_1' }]);

    const ctx = runtime.createRuntimeContext({});
    ctx.store.load('some-unrelated-key', []);
    expect(readStore(home, 'some-unrelated-key')).toBeUndefined();
  });
});

describe('legacy store retirement after migration (no resurrection)', () => {
  it('retires the legacy store so a deleted canonical key stays deleted', () => {
    const home = newHome();
    for (const key of ['listPath', 'listings/default']) removeGlobalStore(key);
    writeStore(home, 'listPath', {
      listings: [{ id: 'job_1', title: 'Engineer I', company: 'Legacy Co' }],
      total: 1,
    });

    const ctx = runtime.createRuntimeContext({});
    // First read migrates the legacy data to the canonical key...
    const loaded = ctx.store.load('listings/default', []);
    expect(loaded.listings.map((l: any) => l.id)).toEqual(['job_1']);
    // ...and retires the legacy source in both store locations, so nothing is
    // left to re-migrate.
    expect(readStore(home, 'listPath')).toBeUndefined();
    expect(readStore(path.join(GLOBAL_STORE_DIR, 'users', '_system'), 'listPath')).toBeUndefined();

    // The user deletes the canonical store.
    ctx.store.delete('listings/default');

    // The next load must not resurrect the migrated data.
    expect(ctx.store.load('listings/default', [])).toEqual([]);
    expect(readStore(home, 'listings/default')).toBeUndefined();
    expect(readStore(path.join(GLOBAL_STORE_DIR, 'users', '_system'), 'listings/default')).toBeUndefined();
  });

  it('retires a migrated legacy profile store the same way', () => {
    const home = newHome();
    for (const key of ['profilePath', 'profiles/default']) removeGlobalStore(key);
    writeStore(home, 'profilePath', { id: 'legacy-default', targetTitles: ['IC'] });

    const ctx = runtime.createRuntimeContext({});
    expect(ctx.store.load('profiles/default', {}).targetTitles).toEqual(['IC']);
    expect(readStore(home, 'profilePath')).toBeUndefined();

    ctx.store.delete('profiles/default');
    expect(ctx.store.load('profiles/default', {})).toEqual({});
    expect(readStore(home, 'profilePath')).toBeUndefined();
  });

  it('leaves the legacy store in place when the canonical store is never empty (no migration, no retirement)', () => {
    const home = newHome();
    writeStore(home, 'listings/default', {
      listings: [{ id: 'job_new', title: 'Current' }],
      total: 1,
    });
    writeStore(home, 'listPath', {
      listings: [{ id: 'job_old', title: 'Stale' }],
      total: 1,
    });

    const ctx = runtime.createRuntimeContext({});
    ctx.store.load('listings/default', []);
    // No migration ran (canonical was not empty), so the legacy copy is untouched.
    expect(readStore(home, 'listPath').listings[0].id).toBe('job_old');
  });
});

describe('read-through migration from Mongo-backed legacy documents (loadAsync)', () => {
  const originalFetch = global.fetch;
  const ORIGINAL_EXECUTOR_URL = process.env.TOOL_EXECUTOR_URL;

  afterEach(() => {
    global.fetch = originalFetch;
    if (ORIGINAL_EXECUTOR_URL === undefined) delete process.env.TOOL_EXECUTOR_URL;
    else process.env.TOOL_EXECUTOR_URL = ORIGINAL_EXECUTOR_URL;
  });

  function mockArtifacts(handlers: Record<string, () => any>): { calls: Array<{ method: string; url: string; body?: any }> } {
    const calls: Array<{ method: string; url: string; body?: any }> = [];
    process.env.ARTIFACTS_URL = 'http://artifacts.test';
    // The skill-store remote calls read/migrate through the executor's
    // skill-store mount, not the artifacts service — point the mirror base at
    // the mocked host so the stubbed fetch intercepts them.
    process.env.TOOL_EXECUTOR_URL = 'http://artifacts.test';
    (global as any).fetch = jest.fn(async (url: string, init?: any) => {
      const method = (init?.method || 'GET').toUpperCase();
      let body: any;
      if (init?.body) {
        body = JSON.parse(init.body);
      }
      calls.push({ method, url, body });
      const respond = handlers[`${method} ${url}`] || (() => ({ ok: false, status: 404 }));
      return respond() as any;
    });
    return { calls };
  }

  function json(ok: boolean, status: number, payload?: unknown) {
    return { ok, status, json: async () => payload };
  }

  it('seeds the canonical key from a legacy Mongo document when the canonical store is empty, preserving _rev', async () => {
    const home = newHome();
    const base = 'http://artifacts.test/api/skill-store/assistant';
    const legacyRecords = [
      { id: 'job_1', title: 'Engineer I', _rev: 3 },
      { id: 'job_2', title: 'Engineer II', _rev: 1 },
    ];
    const { calls } = mockArtifacts({
      [`GET ${base}/listings%2Fdefault`]: () => json(true, 200, { key: 'listings/default', data: null }),
      [`GET ${base}/listPath`]: () => json(true, 200, { key: 'listPath', data: legacyRecords }),
    });

    const ctx = runtime.createRuntimeContext({});
    const loaded = await ctx.store.loadAsync('listings/default', []);

    expect(loaded.map((r: any) => r.id)).toEqual(['job_1', 'job_2']);
    // The canonical key was seeded remotely, with the records' _rev fields intact
    // (the skill-store reconciles arrays by record id, so _rev travels with each
    // record instead of being reset by the migration).
    const post = calls.find((c) => c.method === 'POST');
    expect(post).toBeDefined();
    expect(post!.body.reconcile).toBe(true);
    expect(post!.body.data).toEqual(legacyRecords);
    // And the local mirror got the copy, so later synchronous loads agree.
    expect(readStore(home, 'listings/default')).toEqual(legacyRecords);
  });

  it('does not POST legacy data over a canonical Mongo copy (remote wins, legacy ignored)', async () => {
    newHome();
    const base = 'http://artifacts.test/api/skill-store/assistant';
    const { calls } = mockArtifacts({
      [`GET ${base}/listings%2Fdefault`]: () =>
        json(true, 200, { key: 'listings/default', data: { listings: [{ id: 'job_new' }], total: 1 } }),
    });

    const ctx = runtime.createRuntimeContext({});
    const loaded = await ctx.store.loadAsync('listings/default', []);
    expect(loaded.listings).toEqual([{ id: 'job_new' }]);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('retires the legacy Mongo document after a confirmed migration copy, so a canonical delete stays deleted', async () => {
    const home = newHome();
    removeGlobalStore('listPath');
    removeGlobalStore('listings/default');
    const base = 'http://artifacts.test/api/skill-store/assistant';
    const legacyRecords = [{ id: 'job_1', title: 'Engineer I', _rev: 3 }];
    const handlers: Record<string, () => any> = {
      [`GET ${base}/listings%2Fdefault`]: () => json(true, 200, { key: 'listings/default', data: null }),
      [`GET ${base}/listPath`]: () => json(true, 200, { key: 'listPath', data: legacyRecords }),
      [`POST ${base}/listings%2Fdefault`]: () => json(true, 200, { key: 'listings/default' }),
      [`DELETE ${base}/listPath`]: () => json(true, 200, { key: 'listPath' }),
    };
    const { calls } = mockArtifacts(handlers);

    const ctx = runtime.createRuntimeContext({});
    const loaded = await ctx.store.loadAsync('listings/default', []);
    expect(loaded.map((r: any) => r.id)).toEqual(['job_1']);
    // The legacy document was retired, but only after the canonical copy was
    // confirmed written (_rev travels with the records via the reconcile POST).
    const deletes = calls.filter((c) => c.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0].url.endsWith('/listPath')).toBe(true);

    // Simulate the user deleting the canonical store (clears the local mirror
    // and the remote copy), and the retired legacy key is gone (its GET now 404s).
    delete handlers[`GET ${base}/listPath`];
    await ctx.store.delete('listings/default');
    const reloaded = await ctx.store.loadAsync('listings/default', []);
    expect(reloaded).toEqual([]);
    // No second migration POST: there is nothing left to migrate from.
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('does not retire the legacy Mongo document when the canonical copy failed to write', async () => {
    newHome();
    removeGlobalStore('listPath');
    const base = 'http://artifacts.test/api/skill-store/assistant';
    const handlers: Record<string, () => any> = {
      [`GET ${base}/listings%2Fdefault`]: () => json(true, 200, { key: 'listings/default', data: null }),
      [`GET ${base}/listPath`]: () =>
        json(true, 200, { key: 'listPath', data: [{ id: 'job_1', title: 'Engineer I', _rev: 3 }] }),
      [`POST ${base}/listings%2Fdefault`]: () => json(false, 500, null),
    };
    const { calls } = mockArtifacts(handlers);

    const ctx = runtime.createRuntimeContext({});
    // The handler still sees the data (it came from the legacy read), but the
    // canonical write failed, so the legacy source must survive for a retry.
    await ctx.store.loadAsync('listings/default', []);
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
  });
});
