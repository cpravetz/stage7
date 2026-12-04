import fs from 'fs';
import path from 'path';
import { COMPOSE_ASSISTANT_HOME, resolveDataRoot, TMP_ASSISTANT_HOME, logger } from '@stage7/shared';

// The one default-resolution rule lives in shared (userScopedRoot.ts) so the
// per-user scoping and the base-root policy cannot drift apart. This module
// keeps tool-executor's boot/run check machinery on top of it.
export { COMPOSE_ASSISTANT_HOME, TMP_ASSISTANT_HOME };

/**
 * Resolve the effective persistence root for a run. `persistenceEnvVar` is the
 * skill-declared variable (defaults to ASSISTANT_HOME); an explicit
 * ASSISTANT_HOME still wins so one deployment-wide setting covers every skill.
 */
export function resolvePersistenceRoot(persistenceEnvVar?: string): string {
  return resolveDataRoot(persistenceEnvVar);
}
/** Whether the resolved root is the ephemeral last resort. */
export function isEphemeralRoot(root: string): boolean {
  return root === TMP_ASSISTANT_HOME;
}

export interface PersistenceRootProbe {
  root: string;
  ok: boolean;
  error?: string;
}

/**
 * Prove a root is usable: create it, then write/read/unlink a probe file.
 * Returns the failure instead of throwing so callers choose between
 * fail-fast (boot) and fail-the-run (env injection).
 */
export function probePersistenceRoot(root: string): PersistenceRootProbe {
  try {
    fs.mkdirSync(root, { recursive: true });
    const probe = path.join(root, `.stage7-persistence-probe-${process.pid}`);
    fs.writeFileSync(probe, 'probe');
    try {
      if (fs.readFileSync(probe, 'utf8') !== 'probe') {
        throw new Error('probe file content mismatch');
      }
    } finally {
      try {
        fs.unlinkSync(probe);
      } catch {
        // Nothing left to clean up.
      }
    }
    return { root, ok: true };
  } catch (err) {
    return { root, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Boot-time / run-time persistence check (OD-25 D3). Resolves the effective
 * root exactly as every consumer does, proves it with a probe file, and:
 *
 * - throws when the root is unwritable, so the service fails fast at boot
 *   (index.ts exits) or the run fails loudly (CodeExecutor) instead of skills
 *   appearing to save while every write silently fails;
 * - warns persistently when only the ephemeral /tmp fallback is available.
 */
export function checkPersistenceRoot(persistenceEnvVar?: string): void {
  const envVar = persistenceEnvVar || 'ASSISTANT_HOME';
  const root = resolvePersistenceRoot(persistenceEnvVar);
  const probe = probePersistenceRoot(root);
  if (!probe.ok) {
    throw new Error(
      `Assistant persistence root ${root} is not writable (${probe.error}). ` +
        `Set ${envVar} to a writable directory and restart.`,
    );
  }
  if (isEphemeralRoot(root)) {
    logger.warn(
      { root, envVar },
      `Assistant persistence is using the ephemeral fallback ${TMP_ASSISTANT_HOME}; ` +
        `saved data will not survive a restart. Set ${envVar} to a persistent directory.`,
    );
  } else {
    logger.info({ root }, 'Assistant persistence root verified');
  }
}
