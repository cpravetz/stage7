import path from 'path';

/**
 * Per-user storage scoping (OD-25 D2).
 *
 * Every store read and write is scoped to the signed-in user by appending a
 * `users/<userId>` segment to the effective data root. The segment logic lives
 * here — and only here — because three host-side readers must agree exactly:
 * the runtime env injection (CodeExecutor), the reference-data endpoint, and
 * the skill-store API's local mirror. A fourth reader must import these
 * functions, never re-derive the segment shape.
 *
 * The sandbox side does not use this module: it keeps reading
 * `process.env.ASSISTANT_HOME`, and the user segment arrives via the injected
 * env value. Key strings, derived event ids, and the OD-24 migration maps are
 * untouched (spec Decision 1).
 */

/** The directory under a data root that holds per-user segments. */
export const USER_ROOT_SEGMENT = 'users';

/**
 * Quarantine owner for legacy (ownerless) data on ambiguous deployments:
 * readable by any signed-in user through an explicit `_legacy` scope, writable
 * by none (spec Decision 2).
 */
export const LEGACY_USER_ID = '_legacy';

/**
 * The synthetic owner bucket for ownerless scheduled/event runs (spec
 * Decision 3). Mirrors the trigger model's `SYSTEM_TRIGGER_OWNER`.
 */
export const SYSTEM_USER_ID = '_system';

/**
 * A userId arrives from the verified JWT `sub` (forwarded by the gateway), but
 * this module is also the last line of defense against a crafted segment —
 * direct-port callers can set the header to anything. Only characters that are
 * safe in a path segment survive; everything else collapses to `_`.
 */
function sanitizeUserIdSegment(userId: string): string {
  const sanitized = userId.replace(/[^A-Za-z0-9._-]/g, '_');
  // A segment of only dots is traversal-shaped; collapse it.
  if (/^\.+$/.test(sanitized)) return '_';
  return sanitized;
}

/**
 * The effective data root, resolved exactly as the env-injection points have
 * always resolved it (research §2): ASSISTANT_HOME wins, then the Skill's
 * declared persistence variable, then the host fallback. The fallback default
 * itself is Deliverable D3's concern; D2 only centralizes the expression so D3
 * has one place to change.
 */
export function resolveDataRoot(
  persistenceEnvVar?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    env.ASSISTANT_HOME ||
    (persistenceEnvVar ? env[persistenceEnvVar] : undefined) ||
    `/var/data/stage7/${(persistenceEnvVar || 'assistant').toLowerCase()}`
  );
}

/**
 * The store root for one user's data: `<baseRoot>/users/<userId>`.
 *
 * An absent userId is a caller with no identity — an internal service call or
 * a pre-identity integration. Such callers keep the deployment-scoped base root
 * (today's layout): user-scoped reads only ever look inside their own segment,
 * so unscoped data can never cross a user boundary. Ownerless scheduled and
 * event runs are not "absent" — D1 resolves them to `_system` upstream, and
 * they scope to `users/_system` like any other owner.
 */
export function userScopedRoot(baseRoot: string, userId?: string): string {
  if (!userId || !userId.trim()) return baseRoot;
  return path.join(baseRoot, USER_ROOT_SEGMENT, sanitizeUserIdSegment(userId.trim()));
}

/**
 * The one-liner the three host-side readers call: resolve today's effective
 * root, then append the caller's user segment.
 */
export function resolveUserScopedRoot(
  persistenceEnvVar: string | undefined,
  userId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return userScopedRoot(resolveDataRoot(persistenceEnvVar, env), userId);
}
