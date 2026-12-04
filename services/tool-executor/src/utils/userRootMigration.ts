/**
 * One-time boot migration for ownerless store files (OD-25 D2, spec Decision 2).
 *
 * Before per-user scoping, every skill wrote its store files directly under the
 * deployment root — `ASSISTANT_HOME/<key>.json`, plus the legacy probe paths
 * research §2 catalogued (`/tmp/stage7-store`, `/tmp/career`, cwd `store/`).
 * After D2 those roots are only the ownerless fallback: a signed-in user reads
 * `users/<userId>/...`, so pre-migration files would silently disappear from
 * every user's view. This migration claims them once at boot.
 *
 * Claiming rule (Decision 2): when exactly one admin exists, the ownerless data
 * belongs to them — on a single-admin deployment there is no one else it could
 * be. When the admin count is anything else (zero, many, or the auth service is
 * unreachable), the files quarantine under `users/_legacy`: readable by any
 * signed-in user through an explicit `_legacy` scope, writable by none, so no
 * user's write can ever collide with or overwrite quarantined data.
 *
 * Idempotent by construction: a migrated file no longer sits in a scanned
 * location, so re-running finds nothing to do. A per-file conflict (target
 * exists with different content) aborts that file's claim, never the boot.
 *
 * The scan is recursive (OD-25 review F1): the pre-scoping layout already kept
 * path-shaped stores in nested directories — `listings/default.json`,
 * `profiles/<profileId>.json`, `characters/<scriptId>.json`,
 * `applications/tracking.json` — because `writeLocal` has mkdir'd subdirectories
 * since the OD-24 key fix. A top-level-only scan let those files silently
 * disappear from every user's view; each is migrated with its store key
 * (`<relative path minus .json>`) preserved exactly.
 */

import fs from 'fs';
import path from 'path';
import { httpRequest } from '@stage7/shared';
import { LEGACY_USER_ID, resolveDataRoot, USER_ROOT_SEGMENT } from '@stage7/shared';
import logger from './logger';
import { authBaseUrl, getServiceToken } from './serviceToken';

/** Store roots that held ownerless files before per-user scoping. */
export function ownerlessStoreRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = [
    // The effective base root: the users/ parent the scoped readers hang off.
    resolveDataRoot(undefined, env),
    // Research §2's legacy probe paths, still consulted by ownerless readers.
    '/tmp/stage7-store',
    '/tmp/career',
    path.resolve(process.cwd(), 'store'),
  ];
  return [...new Set(roots)];
}

/**
 * The sole admin's id, or null when the deployment does not have exactly one.
 * Reads the auth service's user list with a service token; an unreachable auth
 * service quarantines rather than guesses.
 */
export async function soleAdminUserId(authUrl = authBaseUrl()): Promise<string | null> {
  try {
    const token = await getServiceToken();
    const res = await httpRequest(`${authUrl}/api/auth/users`, {
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs: 5000,
    });
    if (!res.ok) return null;
    const body = JSON.parse(await res.text()) as { users?: Array<{ id?: string; roles?: string[] }> };
    const admins = (body.users || []).filter((u) => Array.isArray(u.roles) && u.roles.includes('admin') && u.id);
    return admins.length === 1 ? admins[0].id! : null;
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Admin lookup failed; ownerless store files will quarantine under users/_legacy',
    );
    return null;
  }
}

export interface UserRootMigrationReport {
  claimedFor: string | null;
  claimed: Array<{ root: string; key: string }>;
  quarantined: Array<{ root: string; key: string }>;
  conflicts: Array<{ root: string; key: string }>;
}

function sameFileContent(a: string, b: string): boolean {
  try {
    return fs.readFileSync(a, 'utf8') === fs.readFileSync(b, 'utf8');
  } catch {
    return false;
  }
}

/**
 * Claim ownerless `*.json` store files under each root for their owner,
 * walking nested store directories so path-shaped keys
 * (`listings/default`, `characters/<scriptId>`, …) migrate too.
 *
 * Files under a root's `users/` segment are already scoped and are never
 * touched. With `adminUserId` (resolved by {@link soleAdminUserId} or
 * overridden by tests) the files claim for that admin; without one they
 * quarantine under `users/_legacy`.
 */

/**
 * Depth-first enumeration of ownerless `*.json` store files under a root.
 *
 * Recursion is what makes the path-shaped store families migratable (review
 * F1): `characters/<scriptId>.json` and friends live a level down, because
 * `writeLocal` has mkdir'd subdirectories since the OD-24 key fix. The
 * `users/` segment is pruned, not recursed — its contents are already scoped
 * (claim targets from earlier runs), never claim sources.
 */
function collectOwnerlessJsonFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err), dir }, 'Store directory unreadable; skipped in user-root migration');
      return;
    }
    for (const entry of entries) {
      if (entry.name === USER_ROOT_SEGMENT) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.json')) found.push(full);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return found;
}

export async function runUserRootMigration(options?: {
  roots?: string[];
  adminUserId?: string | null;
  listAdmins?: () => Promise<string | null>;
}): Promise<UserRootMigrationReport> {
  const roots = options?.roots ?? ownerlessStoreRoots();
  const admins = options?.adminUserId !== undefined
    ? options.adminUserId
    : (options?.listAdmins ? await options.listAdmins() : await soleAdminUserId());
  const owner = admins || LEGACY_USER_ID;

  const report: UserRootMigrationReport = { claimedFor: admins, claimed: [], quarantined: [], conflicts: [] };

  for (const root of roots) {
    for (const source of collectOwnerlessJsonFiles(root)) {
      // The store key is the root-relative path minus `.json`, with `/`
      // separators — the exact shape `writeLocal` wrote and every reader
      // (`readLocal`, the reference-data fallbacks) resolves by key.
      const key = path.relative(root, source).slice(0, -'.json'.length).split(path.sep).join('/');
      const target = path.join(root, USER_ROOT_SEGMENT, owner, `${key}.json`);

      if (fs.existsSync(target)) {
        if (sameFileContent(source, target)) {
          // Already claimed in an earlier boot: the copy is identical, so the
          // ownerless duplicate is safe to drop.
          fs.rmSync(source);
          report.claimed.push({ root, key });
        } else {
          // _rev conflict on this file: leave it in place for manual
          // resolution rather than overwrite a claimed root.
          logger.warn({ root, key, target }, 'Ownerless store file conflicts with claimed copy; left in place');
          report.conflicts.push({ root, key });
        }
        continue;
      }

      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(source, target);
        (admins ? report.claimed : report.quarantined).push({ root, key });
        logger.info({ root, key, owner, claimed: Boolean(admins) }, 'Ownerless store file migrated');
      } catch (err) {
        // A failed move (permissions, cross-device) aborts this file's claim,
        // not the boot: the file stays ownerless and is logged.
        logger.warn({ err: err instanceof Error ? err.message : String(err), root, key }, 'Ownerless store file could not be migrated; left in place');
        report.conflicts.push({ root, key });
      }
    }
  }

  if (report.claimed.length || report.quarantined.length || report.conflicts.length) {
    logger.info(
      { claimed: report.claimed.length, quarantined: report.quarantined.length, conflicts: report.conflicts.length, owner },
      'User-root migration finished',
    );
  }
  return report;
}
