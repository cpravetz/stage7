import { resolveUserScopedRoot } from '@stage7/shared';
import type { NamedCredentialSource } from '../../services/CredentialProvider';
import { probePersistenceRoot } from '../../utils/persistenceRoot';

/**
 * Point the sandbox env at the per-user persistence root for this run.
 *
 * Per-user storage scoping (OD-25 D2): the shared resolver resolves
 * today's effective root, then appends users/<userId> for runs with
 * an owner. Ownerless scheduled/event runs arrive as _system (D1);
 * identity-less internal runs keep the deployment-scoped root.
 *
 * The root can differ per persistenceEnvVar and per user, so prove
 * it per run: a bad root fails this run loudly (the executor's
 * catch turns the throw into a failed result) instead of every
 * store write silently succeeding while persisting nothing.
 */
export function applyPersistenceEnv(
  env: Record<string, string | undefined>,
  persistenceEnvVar: string,
  userId?: string,
): void {
  const dir = resolveUserScopedRoot(persistenceEnvVar, userId);
  env[persistenceEnvVar || 'ASSISTANT_HOME'] = dir;
  env['ASSISTANT_HOME'] = dir;
  const probe = probePersistenceRoot(dir);
  if (!probe.ok) {
    const envVar = persistenceEnvVar || 'ASSISTANT_HOME';
    throw new Error(
      // Name the variable so the fix is actionable, not just a path
      // (D3's boot-check tests pin this shape).
      `Set ${envVar} to a writable root: assistant persistence root ${dir} `
        + `is not writable (${probe.error}).`,
    );
  }
}

/** Inject resolved credentials into the sandbox env under their logical and mapped names. */
export function applyCredentialEnv(
  env: Record<string, string | undefined>,
  resolvedCreds: Record<string, string | undefined>,
  sourceMappings: NamedCredentialSource[],
): void {
  for (const [key, value] of Object.entries(resolvedCreds)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const source of sourceMappings) {
    const value = resolvedCreds[source.logicalKey];
    if (value !== undefined) {
      if (source.envVar) env[source.envVar] = value;
      if (source.configKey) env[source.configKey] = value;
    }
  }
}
