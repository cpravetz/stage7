/**
 * Per-user storage roots and the one-time ownerless-file migration (OD-25 D2).
 *
 * Two guarantees live here. First, isolation: every host-side reader resolves a
 * user's store root through the same shared resolver, so a write performed as
 * one user lands under that user's `users/<id>` segment and can never surface
 * through another user's root. Second, migration: ownerless files left in the
 * pre-scoping layout are claimed once at boot — for the sole admin when exactly
 * one exists, quarantined under `users/_legacy` otherwise — idempotently, with
 * per-file conflicts aborting only that file's claim.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  LEGACY_USER_ID,
  resolveUserScopedRoot,
  USER_ROOT_SEGMENT,
  userScopedRoot,
} from '@stage7/shared';
import { ownerlessStoreRoots, runUserRootMigration } from '../src/utils/userRootMigration';

const tmpDirs: string[] = [];
const ORIGINAL_ASSISTANT_HOME = process.env.ASSISTANT_HOME;

afterAll(() => {
  if (ORIGINAL_ASSISTANT_HOME === undefined) delete process.env.ASSISTANT_HOME;
  else process.env.ASSISTANT_HOME = ORIGINAL_ASSISTANT_HOME;
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

function newRoot(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `stage7-${label}-`));
  tmpDirs.push(dir);
  return dir;
}

describe('per-user read/write isolation on disk (shared resolver)', () => {
  it('gives two users distinct roots under the same base root', () => {
    const base = newRoot('iso-base');
    const alice = resolveUserScopedRoot('ASSISTANT_HOME', 'user-alice', { ASSISTANT_HOME: base });
    const bob = resolveUserScopedRoot('ASSISTANT_HOME', 'user-bob', { ASSISTANT_HOME: base });

    expect(alice).toBe(path.join(base, USER_ROOT_SEGMENT, 'user-alice'));
    expect(bob).toBe(path.join(base, USER_ROOT_SEGMENT, 'user-bob'));
    expect(alice).not.toBe(bob);
  });

  it('never lets one user\'s write surface in another user\'s root', () => {
    const base = newRoot('iso-write');
    const aliceRoot = resolveUserScopedRoot('ASSISTANT_HOME', 'user-alice', { ASSISTANT_HOME: base });
    const bobRoot = resolveUserScopedRoot('ASSISTANT_HOME', 'user-bob', { ASSISTANT_HOME: base });

    fs.mkdirSync(aliceRoot, { recursive: true });
    fs.writeFileSync(path.join(aliceRoot, 'listings.json'), '{"secret":"alice"}', 'utf8');

    // A reader scoped to bob resolves a different directory; alice's file is
    // not in it, and bob's own write cannot collide with alice's.
    fs.mkdirSync(bobRoot, { recursive: true });
    fs.writeFileSync(path.join(bobRoot, 'listings.json'), '{"secret":"bob"}', 'utf8');

    expect(fs.readFileSync(path.join(bobRoot, 'listings.json'), 'utf8')).toBe('{"secret":"bob"}');
    expect(fs.readFileSync(path.join(aliceRoot, 'listings.json'), 'utf8')).toBe('{"secret":"alice"}');
  });

  it('keeps identity-less callers on the deployment root and sanitizes segments', () => {
    const base = newRoot('iso-ownerless');
    expect(resolveUserScopedRoot('ASSISTANT_HOME', undefined, { ASSISTANT_HOME: base })).toBe(base);
    expect(userScopedRoot(base, 'ev:il/user id')).toBe(path.join(base, USER_ROOT_SEGMENT, 'ev_il_user_id'));
    expect(userScopedRoot(base, '..')).toBe(path.join(base, USER_ROOT_SEGMENT, '_'));
  });
});

describe('one-time migration of ownerless store files', () => {
  it('claims ownerless files for the sole admin', async () => {
    const root = newRoot('mig-claim');
    fs.writeFileSync(path.join(root, 'listings.json'), '{"listings":[]}', 'utf8');
    fs.writeFileSync(path.join(root, 'templates.json'), '[]', 'utf8');

    const report = await runUserRootMigration({ roots: [root], adminUserId: 'user-admin' });

    expect(report.claimedFor).toBe('user-admin');
    expect(report.claimed.map((c) => c.key).sort()).toEqual(['listings', 'templates']);
    expect(fs.readFileSync(path.join(root, USER_ROOT_SEGMENT, 'user-admin', 'listings.json'), 'utf8')).toBe('{"listings":[]}');
    // The ownerless copy is gone — a later migration cannot double-claim it.
    expect(fs.existsSync(path.join(root, 'listings.json'))).toBe(false);
  });

  it('quarantines under users/_legacy when there is no sole admin', async () => {
    const root = newRoot('mig-quarantine');
    fs.writeFileSync(path.join(root, 'profiles.json'), '{"id":"x"}', 'utf8');

    const report = await runUserRootMigration({ roots: [root], adminUserId: null });

    expect(report.quarantined.map((q) => q.key)).toEqual(['profiles']);
    expect(fs.existsSync(path.join(root, USER_ROOT_SEGMENT, LEGACY_USER_ID, 'profiles.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'profiles.json'))).toBe(false);
  });

  it('is idempotent: a second run finds nothing left to move', async () => {
    const root = newRoot('mig-idempotent');
    fs.writeFileSync(path.join(root, 'listings.json'), '{"listings":[]}', 'utf8');

    const first = await runUserRootMigration({ roots: [root], adminUserId: 'user-admin' });
    expect(first.claimed).toHaveLength(1);

    const second = await runUserRootMigration({ roots: [root], adminUserId: 'user-admin' });
    expect(second.claimed).toHaveLength(0);
    expect(second.quarantined).toHaveLength(0);
    expect(second.conflicts).toHaveLength(0);
    expect(fs.existsSync(path.join(root, USER_ROOT_SEGMENT, 'user-admin', 'listings.json'))).toBe(true);
  });

  it('treats an identical ownerless duplicate at an already-claimed path as already migrated', async () => {
    const root = newRoot('mig-dedupe');
    const content = '{"listings":[]}';
    fs.mkdirSync(path.join(root, USER_ROOT_SEGMENT, 'user-admin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'listings.json'), content, 'utf8');
    fs.writeFileSync(path.join(root, USER_ROOT_SEGMENT, 'user-admin', 'listings.json'), content, 'utf8');

    const report = await runUserRootMigration({ roots: [root], adminUserId: 'user-admin' });

    expect(report.conflicts).toHaveLength(0);
    expect(fs.existsSync(path.join(root, 'listings.json'))).toBe(false);
    expect(fs.existsSync(path.join(root, USER_ROOT_SEGMENT, 'user-admin', 'listings.json'))).toBe(true);
  });

  it('leaves a conflicting file in place instead of overwriting the claimed root', async () => {
    const root = newRoot('mig-conflict');
    fs.mkdirSync(path.join(root, USER_ROOT_SEGMENT, 'user-admin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'listings.json'), '{"rev":1}', 'utf8');
    fs.writeFileSync(path.join(root, USER_ROOT_SEGMENT, 'user-admin', 'listings.json'), '{"rev":2}', 'utf8');

    const report = await runUserRootMigration({ roots: [root], adminUserId: 'user-admin' });

    expect(report.conflicts.map((c) => c.key)).toEqual(['listings']);
    // The claimed root wins; the ownerless source stays for manual resolution.
    expect(fs.readFileSync(path.join(root, USER_ROOT_SEGMENT, 'user-admin', 'listings.json'), 'utf8')).toBe('{"rev":2}');
    expect(fs.existsSync(path.join(root, 'listings.json'))).toBe(true);
  });

  it('never touches already-scoped users/ segments or non-store files', async () => {
    const root = newRoot('mig-scope');
    fs.mkdirSync(path.join(root, USER_ROOT_SEGMENT, 'user-alice'), { recursive: true });
    fs.writeFileSync(path.join(root, USER_ROOT_SEGMENT, 'user-alice', 'listings.json'), '{"alice":true}', 'utf8');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'not a store', 'utf8');

    const report = await runUserRootMigration({ roots: [root], adminUserId: 'user-admin' });

    expect(report.claimed).toHaveLength(0);
    expect(report.conflicts).toHaveLength(0);
    expect(fs.readFileSync(path.join(root, USER_ROOT_SEGMENT, 'user-alice', 'listings.json'), 'utf8')).toBe('{"alice":true}');
    expect(fs.readFileSync(path.join(root, 'notes.txt'), 'utf8')).toBe('not a store');
  });

  it('scans the effective base root and the legacy probe paths by default', () => {
    const roots = ownerlessStoreRoots({});
    expect(roots).toContain(resolveUserScopedRoot(undefined, undefined, {}));
    expect(roots).toContain('/tmp/stage7-store');
    expect(roots).toContain('/tmp/career');
  });
});

describe('nested store families migrate with their key shape intact (OD-25 review F1)', () => {
  it('claims every pre-upgrade nested family end to end for the sole admin', async () => {
    const root = newRoot('mig-nested-claim');
    // The exact pre-scoping layout `writeLocal` produced for the canonical
    // path-shaped keys, plus the flat families the old scan already covered.
    const fixtures: Array<[string, string]> = [
      ['listings/default.json', '{"listings":[{"id":"job-1"}]}'],
      ['profiles/prof-1.json', '{"name":"Pre-upgrade user"}'],
      ['characters/script-9.json', '[{"name":"HERO"},{"name":"VILLAIN"}]'],
      ['applications/tracking.json', '{"applications":[{"company":"OmegaCorp"}]}'],
      ['templates.json', '[{"name":"legacy resume"}]'],
    ];
    for (const [rel, content] of fixtures) {
      fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content, 'utf8');
    }

    const report = await runUserRootMigration({ roots: [root], adminUserId: 'user-admin' });

    expect(report.claimedFor).toBe('user-admin');
    expect(report.claimed.map((c) => c.key).sort()).toEqual([
      'applications/tracking',
      'characters/script-9',
      'listings/default',
      'profiles/prof-1',
      'templates',
    ]);
    // Nothing was quarantined or dropped: every family is claimed.
    expect(report.quarantined).toHaveLength(0);
    expect(report.conflicts).toHaveLength(0);

    // Visible to the claimed owner: each file sits at the path the user's
    // own scoped root resolves to, content byte-identical.
    const userRoot = resolveUserScopedRoot('ASSISTANT_HOME', 'user-admin', { ASSISTANT_HOME: root });
    for (const [rel, content] of fixtures) {
      expect(fs.readFileSync(path.join(userRoot, rel), 'utf8')).toBe(content);
      expect(fs.existsSync(path.join(root, rel))).toBe(false);
    }
  });

  it('quarantines nested families under users/_legacy when there is no sole admin, invisible to users', async () => {
    const root = newRoot('mig-nested-quarantine');
    fs.mkdirSync(path.join(root, 'characters'), { recursive: true });
    fs.writeFileSync(path.join(root, 'characters', 'script-9.json'), '[{"name":"HERO"}]', 'utf8');
    fs.mkdirSync(path.join(root, 'applications'), { recursive: true });
    fs.writeFileSync(path.join(root, 'applications', 'tracking.json'), '{"applications":[]}', 'utf8');

    const report = await runUserRootMigration({ roots: [root], adminUserId: null });

    expect(report.quarantined.map((q) => q.key).sort()).toEqual(['applications/tracking', 'characters/script-9']);
    expect(fs.readFileSync(path.join(root, USER_ROOT_SEGMENT, LEGACY_USER_ID, 'characters', 'script-9.json'), 'utf8'))
      .toBe('[{"name":"HERO"}]');
    expect(fs.existsSync(path.join(root, 'characters', 'script-9.json'))).toBe(false);

    // Quarantined is not resurrected into a user's view: a signed-in user's
    // root contains nothing of it (the fix CLAIMS or QUARANTINES — it never
    // drops, but it also never hands legacy data to a user segment).
    const someUserRoot = resolveUserScopedRoot('ASSISTANT_HOME', 'user-alice', { ASSISTANT_HOME: root });
    expect(fs.existsSync(path.join(someUserRoot, 'characters', 'script-9.json'))).toBe(false);
  });

  it('aborts a conflicting nested file per file and migrates its siblings', async () => {
    const root = newRoot('mig-nested-conflict');
    fs.mkdirSync(path.join(root, USER_ROOT_SEGMENT, 'user-admin', 'characters'), { recursive: true });
    fs.mkdirSync(path.join(root, 'characters'), { recursive: true });
    fs.writeFileSync(path.join(root, 'characters', 'script-9.json'), '{"rev":1}', 'utf8');
    fs.writeFileSync(path.join(root, USER_ROOT_SEGMENT, 'user-admin', 'characters', 'script-9.json'), '{"rev":2}', 'utf8');
    fs.mkdirSync(path.join(root, 'listings'), { recursive: true });
    fs.writeFileSync(path.join(root, 'listings', 'default.json'), '{"listings":[]}', 'utf8');

    const report = await runUserRootMigration({ roots: [root], adminUserId: 'user-admin' });

    // Only the conflicting file aborts; the nested sibling still claims.
    expect(report.conflicts.map((c) => c.key)).toEqual(['characters/script-9']);
    expect(report.claimed.map((c) => c.key)).toEqual(['listings/default']);
    expect(fs.readFileSync(path.join(root, 'characters', 'script-9.json'), 'utf8')).toBe('{"rev":1}');
    expect(fs.readFileSync(path.join(root, USER_ROOT_SEGMENT, 'user-admin', 'characters', 'script-9.json'), 'utf8')).toBe('{"rev":2}');
  });

  it('aborts a conflicting nested quarantine per file (multi-admin case)', async () => {
    const root = newRoot('mig-nested-legacy-conflict');
    fs.mkdirSync(path.join(root, USER_ROOT_SEGMENT, LEGACY_USER_ID, 'characters'), { recursive: true });
    fs.mkdirSync(path.join(root, 'characters'), { recursive: true });
    fs.writeFileSync(path.join(root, 'characters', 'script-9.json'), '{"rev":1}', 'utf8');
    fs.writeFileSync(path.join(root, USER_ROOT_SEGMENT, LEGACY_USER_ID, 'characters', 'script-9.json'), '{"rev":9}', 'utf8');

    const report = await runUserRootMigration({ roots: [root], adminUserId: null });

    expect(report.conflicts.map((c) => c.key)).toEqual(['characters/script-9']);
    expect(report.quarantined).toHaveLength(0);
    // The ownerless source stays for manual resolution.
    expect(fs.readFileSync(path.join(root, 'characters', 'script-9.json'), 'utf8')).toBe('{"rev":1}');
  });

  it('is idempotent for nested layouts: a second run finds nothing left to move', async () => {
    const root = newRoot('mig-nested-idempotent');
    fs.mkdirSync(path.join(root, 'characters'), { recursive: true });
    fs.writeFileSync(path.join(root, 'characters', 'script-9.json'), '[{"name":"HERO"}]', 'utf8');
    fs.mkdirSync(path.join(root, 'listings'), { recursive: true });
    fs.writeFileSync(path.join(root, 'listings', 'default.json'), '{"listings":[]}', 'utf8');

    const first = await runUserRootMigration({ roots: [root], adminUserId: 'user-admin' });
    expect(first.claimed).toHaveLength(2);

    const second = await runUserRootMigration({ roots: [root], adminUserId: 'user-admin' });
    expect(second.claimed).toHaveLength(0);
    expect(second.quarantined).toHaveLength(0);
    expect(second.conflicts).toHaveLength(0);
    expect(fs.existsSync(path.join(root, USER_ROOT_SEGMENT, 'user-admin', 'characters', 'script-9.json'))).toBe(true);
  });

  it('never recurses into users/ segments: scoped nested files are not claim sources', async () => {
    const root = newRoot('mig-nested-scope');
    fs.mkdirSync(path.join(root, USER_ROOT_SEGMENT, 'user-alice', 'characters'), { recursive: true });
    fs.writeFileSync(path.join(root, USER_ROOT_SEGMENT, 'user-alice', 'characters', 'script-1.json'), '{"alice":true}', 'utf8');

    const report = await runUserRootMigration({ roots: [root], adminUserId: 'user-admin' });

    expect(report.claimed).toHaveLength(0);
    expect(report.quarantined).toHaveLength(0);
    expect(report.conflicts).toHaveLength(0);
    expect(fs.readFileSync(path.join(root, USER_ROOT_SEGMENT, 'user-alice', 'characters', 'script-1.json'), 'utf8'))
      .toBe('{"alice":true}');
  });
});
