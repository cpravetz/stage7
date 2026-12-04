/**
 * The runtime's flat-key global-store fallback is user-scoped (OD-25 D5 fix 1).
 *
 * The runtime syncs every save to a shared collection store
 * (`STAGE7_GLOBAL_STORE_DIR`) so a skill can read what a sibling skill wrote
 * when its own domain dir is cold. Before the fix that store was one flat
 * directory: user A's save landed at `<root>/<key>.json`, and user B's cold
 * read — a domain-dir miss — fell back to that shared copy and merged A's
 * records into B's run. Path-shaped keys never leaked (the sync could not
 * create nested directories); flat keys like `templates` did.
 *
 * After the fix every global-store read and write is scoped to the run's user
 * (`users/<userId>` under the root, ownerless runs under `users/_system`), so
 * the fallback can only ever surface the acting user's own records.
 *
 * Harness constraints (the runtime is plain CommonJS, loaded the way a skill
 * loads it, and models one skill process): `STAGE7_GLOBAL_STORE_DIR` is read
 * once at module load, so the shared root is fixed for this file and set
 * before the `require`; and the run context is module-scoped, so a test
 * creates one context, finishes its writes, and only then creates the next
 * user's context — exactly the sequential-process shape the e2e suite spawns.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

const ORIGINAL_ASSISTANT_HOME = process.env.ASSISTANT_HOME;
const ORIGINAL_ARTIFACTS_URL = process.env.ARTIFACTS_URL;
const ORIGINAL_GLOBAL_STORE_DIR = process.env.STAGE7_GLOBAL_STORE_DIR;
const ORIGINAL_TOOL_EXECUTOR_URL = process.env.TOOL_EXECUTOR_URL;
const ORIGINAL_SKILL_STORE_URL = process.env.STAGE7_SKILL_STORE_URL;

// The shared global store root — fixed before the runtime module is loaded,
// because the module captures the env value once.
const globalStoreRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-user-scope-global-'));
process.env.STAGE7_GLOBAL_STORE_DIR = globalStoreRoot;
// No remote layer: every read below exercises the file fallback, not the API.
delete process.env.ARTIFACTS_URL;
delete process.env.TOOL_EXECUTOR_URL;
delete process.env.STAGE7_SKILL_STORE_URL;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const runtime = require('../src/adk/shared/stage7-runtime.js') as {
  createRuntimeContext: (opts?: Record<string, unknown>) => any;
};

const tmpDirs: string[] = [globalStoreRoot];

beforeEach(() => {
  // Fresh segments per test: the shared root itself is fixed at module load
  // (the runtime captures the env once), but what previous tests left under
  // users/ must not bleed into the next assertion.
  try {
    fs.rmSync(path.join(globalStoreRoot, 'users'), { recursive: true, force: true });
  } catch {
    // best effort
  }
});

/** A user's run context with its own domain dir, sharing the global root. */
function contextFor(userId?: string): { ctx: any; home: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-user-scope-home-'));
  tmpDirs.push(home);
  process.env.ASSISTANT_HOME = home;
  return { ctx: runtime.createRuntimeContext({ userId }), home };
}

afterAll(() => {
  if (ORIGINAL_ASSISTANT_HOME === undefined) delete process.env.ASSISTANT_HOME;
  else process.env.ASSISTANT_HOME = ORIGINAL_ASSISTANT_HOME;
  if (ORIGINAL_ARTIFACTS_URL === undefined) delete process.env.ARTIFACTS_URL;
  else process.env.ARTIFACTS_URL = ORIGINAL_ARTIFACTS_URL;
  if (ORIGINAL_GLOBAL_STORE_DIR === undefined) delete process.env.STAGE7_GLOBAL_STORE_DIR;
  else process.env.STAGE7_GLOBAL_STORE_DIR = ORIGINAL_GLOBAL_STORE_DIR;
  if (ORIGINAL_TOOL_EXECUTOR_URL === undefined) delete process.env.TOOL_EXECUTOR_URL;
  else process.env.TOOL_EXECUTOR_URL = ORIGINAL_TOOL_EXECUTOR_URL;
  if (ORIGINAL_SKILL_STORE_URL === undefined) delete process.env.STAGE7_SKILL_STORE_URL;
  else process.env.STAGE7_SKILL_STORE_URL = ORIGINAL_SKILL_STORE_URL;
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

describe('flat-key global-store fallback is scoped per user (OD-25 D5 fix 1)', () => {
  it("a later user's cold read of a flat key returns only their own records", () => {
    // Alice's run: save under the flat key the resume manager uses, then her
    // process ends. The sync lands in HER segment of the shared store.
    const alice = contextFor('alice');
    alice.ctx.store.save('templates', [{ id: 'tpl_1', name: 'Alice Resume' }]);
    expect(alice.ctx.store.load('templates', []).map((r: any) => r.id)).toEqual(['tpl_1']);

    // Bob's run cold-loads the same key: empty domain dir, and the fallback
    // must not hand him Alice's segment.
    const bob = contextFor('bob');
    expect(bob.ctx.store.load('templates', [])).toEqual([]);
  });

  it('keeps each user’s synced copy in their own segment of the shared root', () => {
    const alice = contextFor('alice');
    alice.ctx.store.save('templates', [{ id: 'tpl_a', name: 'Alice Resume' }]);

    const bob = contextFor('bob');
    bob.ctx.store.save('templates', [{ id: 'tpl_b', name: 'Bob Resume' }]);

    const aliceSegment = path.join(globalStoreRoot, 'users', 'alice', 'templates.json');
    const bobSegment = path.join(globalStoreRoot, 'users', 'bob', 'templates.json');
    expect(JSON.parse(fs.readFileSync(aliceSegment, 'utf8')).map((r: any) => r.id))
      .toEqual(['tpl_a']);
    expect(JSON.parse(fs.readFileSync(bobSegment, 'utf8')).map((r: any) => r.id))
      .toEqual(['tpl_b']);
    // Nothing at the flat root anymore: the shared layout has no top-level keys.
    expect(fs.existsSync(path.join(globalStoreRoot, 'templates.json'))).toBe(false);
  });

  it('does not let a save reconcile another user’s records into the writer’s store', () => {
    const alice = contextFor('alice');
    alice.ctx.store.save('templates', [{ id: 'tpl_a', name: 'Alice Resume' }]);

    // Bob loads (cold — gets []), then saves his own record: the reconcile
    // merges against his current copy, which no longer can contain Alice's.
    const bob = contextFor('bob');
    expect(bob.ctx.store.load('templates', [])).toEqual([]);
    bob.ctx.store.save('templates', [{ id: 'tpl_b', name: 'Bob Resume' }]);

    const bobFiles = bob.ctx.store.load('templates', []);
    expect(bobFiles.map((r: any) => r.id)).toEqual(['tpl_b']);
    expect(bobFiles.map((r: any) => r.name)).not.toContain('Alice Resume');
  });

  it('scopes an ownerless run to users/_system, never to a user segment', () => {
    const system = contextFor();
    system.ctx.store.save('templates', [{ id: 'tpl_s', name: 'System' }]);

    const alice = contextFor('alice');
    expect(alice.ctx.store.load('templates', [])).toEqual([]);

    const systemSegment = path.join(globalStoreRoot, 'users', '_system', 'templates.json');
    expect(fs.existsSync(systemSegment)).toBe(true);
  });

  it('quarantines a user id that is unusable as a path segment into users/_legacy', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-user-scope-hostile-'));
    tmpDirs.push(home);
    process.env.ASSISTANT_HOME = home;
    // An all-dot id is traversal-shaped; the sanitizer collapses it, and the
    // write lands in the quarantine bucket, never in a resolved parent path.
    const hostile = runtime.createRuntimeContext({ userId: '..' });
    hostile.store.save('templates', [{ id: 'tpl_h' }]);

    const legacyFile = path.join(globalStoreRoot, 'users', '_legacy', 'templates.json');
    expect(fs.existsSync(legacyFile)).toBe(true);
    // A separator-bearing id stays a single safe segment: slashes collapse to
    // underscores, so there is no path to traverse out of the shared root.
    const slashy = runtime.createRuntimeContext({ userId: '../../escape' });
    slashy.store.save('templates', [{ id: 'tpl_s' }]);
    expect(fs.existsSync(path.join(globalStoreRoot, 'users', '.._.._escape', 'templates.json'))).toBe(true);
    expect(fs.existsSync(path.join(globalStoreRoot, 'escape', 'templates.json'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'users'))).toBe(false);
  });
});
