/**
 * Boot-time Haux channel start (the tool-executor's startup hook).
 *
 * When the default tenant already has a configured Haux connection, the
 * outbound command channel must open on boot — Haux refuses every run.*
 * command as 'offline' until it does. Extracted from index.ts as a pure
 * function over injected readers so the gating rules are unit-testable:
 *
 * - unconfigured (no settings document) → a single info line, no retry, no
 *   timer — an unconfigured tenant is disabled by choice, not broken.
 * - configured but the vault cannot serve the secret → warn, no retry: the
 *   operator must fix the vault; retrying cannot succeed.
 * - unavailable (artifacts/vault unreachable at boot — normal during compose
 *   startup) → retry with backoff: the one-shot read this replaces left the
 *   channel closed until the next register/rotate whenever a dependency
 *   lost the boot race, which is exactly the "configured but disconnected"
 *   deployed symptom.
 */

import logger from '../utils/logger';
import {
  listConfiguredHauxTenants,
  readHauxTenantConfigWithStatus,
  readHauxHookSecret,
} from './tenant-config';
import { startHauxChannel, buildDeclaration, publishHauxDeclaration } from './adapter';

/** Backoff for the boot-time availability retry: 5s doubling to a 60s cap. */
const BOOT_RETRY_BASE_MS = 5_000;
const BOOT_RETRY_MAX_MS = 60_000;

export interface ChannelBootDeps {
  readConfig: typeof readHauxTenantConfigWithStatus;
  readSecret: typeof readHauxHookSecret;
  startChannel: typeof startHauxChannel;
  /** Publishes the full declaration (incl. userAuth) to Haux. Optional; when
   * present it runs after the channel opens so a restart re-declares the
   * backend's auth pages without needing a re-registration. Returns the
   * upstream status (0 = network failure) so boot can log refusals. */
  publishDeclaration?: (origin: string, connectionId: string, secret: string, tenantId?: string) => Promise<{ status: number }>;
  /** Lists every tenant that has a Haux connection configured (multi-tenant
   * boot: startup must open the channel for whichever tenant registered, not
   * only the hard-coded default). */
  listTenants?: () => Promise<string[]>;
  /** The wait between availability retries; tests inject a no-op. */
  delay?: (ms: number) => Promise<void>;
}

/** The default dependencies — the real config/secret readers and adapter. */
function defaultDeps(): ChannelBootDeps {
  return {
    readConfig: readHauxTenantConfigWithStatus,
    readSecret: readHauxHookSecret,
    startChannel: startHauxChannel,
    publishDeclaration: async (origin, connectionId, secret, tenantId) => ({
      status: (await publishHauxDeclaration(origin, connectionId, secret, buildDeclaration(undefined, tenantId))).status,
    }),
    listTenants: listConfiguredHauxTenants,
    delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/**
 * Open the Haux channel at boot when the tenant's connection is configured.
 * Resolves only when the channel was started or the tenant is unconfigured;
 * availability outages keep the retry loop alive (bounded by backoff, never
 * exponential-unbounded — a stuck artifacts service logs a line per attempt,
 * it does not spin).
 */
export async function openChannelAtBoot(
  tenantId: string,
  deps: ChannelBootDeps = defaultDeps(),
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    let result;
    try {
      result = await deps.readConfig(tenantId);
    } catch (err) {
      // The readers are contract-never-throw; a throw here is a programming
      // error and must surface, not loop.
      logger.error({ err: err instanceof Error ? err.message : String(err) }, 'Haux channel boot read threw');
      return;
    }
    if (result.status === 'unconfigured') {
      logger.info({ tenantId }, 'No Haux connection configured; outbound channel stays closed');
      return;
    }
    if (result.status === 'unavailable') {
      const delay = Math.min(BOOT_RETRY_MAX_MS, BOOT_RETRY_BASE_MS * 2 ** attempt);
      logger.warn({ tenantId, attempt: attempt + 1, delayMs: delay }, 'Haux config unavailable at boot; retrying');
      await (deps.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(delay);
      continue;
    }
    // configured
    const secret = await deps.readSecret(tenantId);
    if (!secret) {
      logger.warn(
        { tenantId },
        'Haux connection is configured but its hook secret cannot be read from the vault; outbound channel stays closed until the vault recovers (re-register or restart to retry)',
      );
      return;
    }
    await deps.startChannel(result.config!.hauxOrigin ?? '', result.config!.connectionId, secret, tenantId);
    if (deps.publishDeclaration) {
      try {
        const published = await deps.publishDeclaration(result.config!.hauxOrigin ?? '', result.config!.connectionId, secret, tenantId);
        if (published.status !== 200) {
          logger.warn(
            { tenantId, connectionId: result.config!.connectionId, status: published.status },
            'Haux declaration publish at boot failed; the connection stays usable',
          );
        }
      } catch (err) {
        logger.warn(
          { tenantId, err: err instanceof Error ? err.message : String(err) },
          'Haux declaration publish at boot failed; the connection stays usable',
        );
      }
    }
    return;
  }
}

/**
 * Open the Haux channel at boot for EVERY tenant with a configured connection:
 * the default tenant first, then any other tenant the artifacts service knows
 * a `haux/connection` document for. Without discovery a connection registered
 * under a tenant other than the default never opened its channel at startup
 * (the "No Haux connection configured; outbound channel stays closed" log while
 * the operator had in fact registered one). Discovery failures degrade to the
 * default tenant alone — never to a crash or a closed default.
 */
export async function openChannelsAtBoot(
  defaultTenantId: string,
  deps: ChannelBootDeps = defaultDeps(),
): Promise<void> {
  let tenants: string[] = [defaultTenantId];
  if (deps.listTenants) {
    try {
      const discovered = await deps.listTenants();
      tenants = [...new Set([defaultTenantId, ...discovered])];
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Haux tenant discovery at boot failed; opening the default tenant only',
      );
    }
  }
  await Promise.all(tenants.map((tenantId) => openChannelAtBoot(tenantId, deps)));
}
