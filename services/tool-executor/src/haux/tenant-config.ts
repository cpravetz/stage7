/**
 * Per-tenant Haux connection configuration (OD-54 D2).
 *
 * The connection a tenant's pushes go through is tenant data, not deployment
 * env: a settings document (artifacts `documents` collection, collection
 * `settings`, id `haux/connection`) holds the non-secret operational config,
 * and two vault secrets hold the credentials — the connection's hook secret
 * and the tenant's Haux registration token (`hauxr_…`, minted by Haux's
 * operator; D1).
 *
 * Resolution, per push: the tenant's stored config — the settings document
 * plus the tenant-scoped vault secret — and nothing else. Unconfigured (no
 * document, or a secret that cannot be read) is null — the silent no-op:
 * disabled, not degraded. A resolution failure (vault unreachable, malformed
 * record) is warn-and-skip: emission is best-effort by contract and must
 * never fail or delay a run.
 *
 * The artifacts read/delete are service-to-service (no user identity
 * headers), so the documents route scopes them by the explicit query tenant
 * (`?tenantId=`) — the channel `documentTenant` honors for headerless
 * callers on the body-less GET/DELETE routes. The verified-header channel is
 * unavailable here: there is no user identity to stamp.
 */

import { httpRequest, interServiceTimeoutMs, logger } from '@stage7/shared';
import { decryptVaultSecret } from '../utils/vaultClient';

/** The artifacts service base URL (docker-compose service name default). */
export function artifactsBaseUrl(): string {
  return process.env.ARTIFACTS_URL || 'http://artifacts:4200';
}

/** The settings document id holding the tenant's Haux connection config. */
export const HAUX_SETTINGS_DOC_ID = 'haux/connection';
/** The settings collection the document lives in (Settings.tsx's collection). */
export const HAUX_SETTINGS_COLLECTION = 'settings';
/** Vault secret name: the connection's hook secret (per connection). */
export const HAUX_HOOK_SECRET_NAME = 'haux-hook-secret';
/** Vault secret name: the tenant's Haux registration token (`hauxr_…`). */
export const HAUX_REGISTRATION_TOKEN_NAME = 'haux-registration-token';

/** The non-secret half of a tenant's Haux connection config. */
export interface HauxTenantConfig {
  /** The Haux connection id (haux-side `conn_…`). */
  connectionId: string;
  /** Full hook-ingest URL including the `/v1/connections/<id>/hooks` path. */
  hookUrl: string;
  /** The Haux deployment's origin, for the Open-Haux nav (runtime value). */
  hauxOrigin?: string;
}

/** The connection a push goes through — the seam's resolution result. */
export interface HauxConnection {
  url: string;
  credential: string;
}

/** Narrow unknown JSON to a valid tenant config record; null when malformed. */
export function parseHauxTenantConfig(data: unknown): HauxTenantConfig | null {
  if (data === null || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const connectionId = typeof record.connectionId === 'string' ? record.connectionId.trim() : '';
  const hookUrl = typeof record.hookUrl === 'string' ? record.hookUrl.trim() : '';
  if (!connectionId || !hookUrl) return null;
  const hauxOrigin = typeof record.hauxOrigin === 'string' && record.hauxOrigin.trim()
    ? record.hauxOrigin.trim()
    : undefined;
  return { connectionId, hookUrl, ...(hauxOrigin ? { hauxOrigin } : {}) };
}

/** Why a tenant config read came back empty. */
export type HauxConfigReadStatus = 'configured' | 'unconfigured' | 'unavailable';

export interface HauxConfigReadResult {
  status: HauxConfigReadStatus;
  config: HauxTenantConfig | null;
}

/**
 * Read the tenant's config with the empty cause distinguished: boot needs it
 * because the two empties want opposite treatment — 'unconfigured' is the
 * tenant's choice (do not retry, do not warn beyond a line), while
 * 'unavailable' is a transient outage of artifacts/vault at boot (retry —
 * a one-shot read that fails during compose startup would leave the channel
 * closed until the next register/rotate even though the tenant configured
 * everything correctly).
 */
export async function readHauxTenantConfigWithStatus(tenantId: string): Promise<HauxConfigReadResult> {
  const target = new URL(
    `/api/artifacts/documents/${encodeURIComponent(HAUX_SETTINGS_DOC_ID)}?tenantId=${encodeURIComponent(tenantId)}`,
    artifactsBaseUrl(),
  );
  try {
    const response = await httpRequest(target.toString(), {
      method: 'GET',
      timeoutMs: interServiceTimeoutMs(),
    });
    if (response.status === 404) return { status: 'unconfigured', config: null };
    if (!response.ok) {
      logger.warn({ tenantId, status: response.status }, 'Haux tenant config read failed');
      return { status: 'unavailable', config: null };
    }
    const doc = (await response.json()) as { data?: unknown };
    const config = parseHauxTenantConfig(doc?.data);
    return config
      ? { status: 'configured', config }
      : { status: 'unconfigured', config: null };
  } catch (err) {
    logger.warn(
      { tenantId, err: err instanceof Error ? err.message : String(err) },
      'Haux tenant config read failed',
    );
    return { status: 'unavailable', config: null };
  }
}

/**
 * Read the tenant's Haux connection settings document from the artifacts
 * service. Null when unconfigured, the service is unreachable, or the record
 * is malformed — a config read never throws into the push path.
 */
export async function readHauxTenantConfig(tenantId: string): Promise<HauxTenantConfig | null> {
  return (await readHauxTenantConfigWithStatus(tenantId)).config;
}

/**
 * The tenant's hook secret from the vault. Undefined when absent or when the
 * vault cannot serve the read — the caller treats the connection as disabled
 * (no push), never an unauthenticated attempt.
 */
export async function readHauxHookSecret(tenantId: string): Promise<string | undefined> {
  try {
    const result = await decryptVaultSecret({ byName: HAUX_HOOK_SECRET_NAME, tenantId });
    if (result.ok && result.plaintext && result.plaintext.trim()) {
      return result.plaintext.trim();
    }
    return undefined;
  } catch (err) {
    logger.warn(
      { tenantId, err: err instanceof Error ? err.message : String(err) },
      'Haux hook secret decrypt failed',
    );
    return undefined;
  }
}

/**
 * The connection for a run's tenant: the tenant's stored config only —
 * settings document + vault secret. Null when unconfigured (the disabled
 * contract). Never throws — a resolution failure degrades to the disabled
 * no-op, and a total miss is a silent no-op upstream.
 */
export async function hauxConnectionForTenant(
  tenantId: string | undefined,
): Promise<HauxConnection | null> {
  if (!tenantId) return null;
  const config = await readHauxTenantConfig(tenantId);
  if (!config) return null;
  const credential = await readHauxHookSecret(tenantId);
  // A configured connection whose secret cannot be read must not push:
  // an unauthenticated POST is a guaranteed 401 loss at Haux and would
  // silently leak run metadata to whichever host the hook URL points at.
  // Skipping is the honest degradation — disabled, not degraded.
  if (!credential) return null;
  return { url: config.hookUrl, credential };
}

/**
 * List every tenant that has a Haux connection settings document. The
 * artifacts `/api/artifacts/documents/search` route is the service-to-service
 * read (no user identity) and returns the matching documents across tenants;
 * the document's own `tenantId` is what we collect. Returns [] when the
 * service is unreachable or the response is malformed — boot then simply
 * falls back to the default tenant (never a crash, never a closed default).
 */
export async function listConfiguredHauxTenants(): Promise<string[]> {
  const target = new URL('/api/artifacts/documents/search', artifactsBaseUrl());
  try {
    const response = await httpRequest(target.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        collection: HAUX_SETTINGS_COLLECTION,
        limit: 200,
      }),
      timeoutMs: interServiceTimeoutMs(),
    });
    if (!response.ok) {
      logger.warn({ status: response.status }, 'Haux tenant discovery failed');
      return [];
    }
    const payload = (await response.json()) as { documents?: Array<{ id?: unknown; tenantId?: unknown }> };
    const tenants = new Set<string>();
    for (const doc of payload.documents ?? []) {
      if (doc.id !== HAUX_SETTINGS_DOC_ID) continue;
      if (typeof doc.tenantId === 'string' && doc.tenantId.trim()) tenants.add(doc.tenantId.trim());
    }
    return [...tenants];
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Haux tenant discovery failed',
    );
    return [];
  }
}
