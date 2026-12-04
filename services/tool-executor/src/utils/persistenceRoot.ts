import fs from 'fs';
import os from 'os';
import path from 'path';
import { logger } from '@stage7/shared';

/**
 * The one default-resolution rule for assistant persistence roots (OD-25 D3).
 *
 * Before this module there were three divergent fallbacks picked by whichever
 * layer resolved first: the host executors fell back to the unmounted
 * /var/data/stage7 (silent data loss outside Docker), the sandbox runtime fell
 * back to /tmp/stage7 (ephemeral), and the reference-data endpoint fell back to
 * /tmp/career (nothing ever writes there). Every reader and writer now goes
 * through here:
 *
 * 1. Explicit env wins — ASSISTANT_HOME, then the skill's own
 *    persistenceEnvVar (e.g. CAREER_HOME) when it differs.
 * 2. Compose/docker: /var/lib/stage7/tool-executor/assistant-home, which rides
 *    the tool_executor_data volume docker-compose.yaml already mounts.
 * 3. Native dev (no container): ~/.stage7/assistant-home — user-writable and
 *    non-ephemeral.
 * 4. /tmp/stage7 as a last resort only; the boot check warns loudly when the
 *    resolved root lands there.
 */

/** Compose default: rides the volume mounted at /var/lib/stage7/tool-executor. */
export const COMPOSE_ASSISTANT_HOME = '/var/lib/stage7/tool-executor/assistant-home';
/** Last-resort fallback for ephemeral runs; never the intended default. */
export const TMP_ASSISTANT_HOME = '/tmp/stage7';
/** Sentinel file Linux Docker/Podman create in the container's root. */
const CONTAINER_MARKER = '/.dockerenv';

function inContainer(): boolean {
  try {
    return fs.existsSync(CONTAINER_MARKER);
  } catch {
    return false;
  }
}

/**
 * Resolve the effective persistence root for a run. `persistenceEnvVar` is the
 * skill-declared variable (defaults to ASSISTANT_HOME); an explicit
 * ASSISTANT_HOME still wins so one deployment-wide setting covers every skill.
 */
export function resolvePersistenceRoot(persistenceEnvVar?: string): string {
  const domainVar =
    persistenceEnvVar && persistenceEnvVar !== 'ASSISTANT_HOME' ? persistenceEnvVar : undefined;
  const configured =
    process.env.ASSISTANT_HOME || (domainVar ? process.env[domainVar] : undefined);
  if (configured) return configured;
  if (inContainer()) return COMPOSE_ASSISTANT_HOME;
  // process.env.HOME first: os.homedir() can ignore a pinned HOME (observed in
  // jest workers), and tests pin HOME to keep the native fallback ephemeral.
  const home = process.env.HOME || os.homedir();
  if (home) return path.join(home, '.stage7', 'assistant-home');
  return TMP_ASSISTANT_HOME;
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
