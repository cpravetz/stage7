/**
 * Tenant-scoped Haux connection lifecycle API (OD-54 D2).
 *
 * Register / rotate / remove a tenant's Haux connection with no shell and no
 * env access: the route calls Haux's lifecycle endpoints using the tenant's
 * stored registration credential (the `hauxr_` token a Haux operator mints —
 * D1 in cpravetz/haux), stores the returned hook secret and the registration
 * token in the vault (AES-256-GCM, tenant-scoped), and keeps the non-secret
 * operational config (connectionId, full hook URL, runtime hauxOrigin) in the
 * tenant's settings document.
 *
 * Tenant identity comes from the gateway-stamped verified headers only — a
 * body tenantId is a claim and is refused when it disagrees. The lifecycle
 * calls to Haux are synchronous-with-the-request here (the user is waiting on
 * the minted secret); a Haux failure surfaces as the upstream status, never
 * as a half-saved local record: the settings document is written only after
 * the vault writes succeed.
 */

import net from 'node:net';

import { Router } from 'express';
import { z } from 'zod';
import { isPrivateAddress, resolveHostnameAddresses } from '../utils/hostname';
import {
  asyncHandler,
  httpRequest,
  interServiceTimeoutMs,
  logger,
  requestTenantId,
  requireTenantContext,
  Stage7Error,
} from '@stage7/shared';
import {
  decryptVaultSecret,
  upsertVaultSecretByName,
} from '../utils/vaultClient';
import {
  HAUX_HOOK_SECRET_NAME,
  HAUX_REGISTRATION_TOKEN_NAME,
  HAUX_SETTINGS_COLLECTION,
  HAUX_SETTINGS_DOC_ID,
  artifactsBaseUrl,
  readHauxTenantConfig,
} from '../haux/tenant-config';

const router: Router = Router();
router.use(requireTenantContext());

/** The Haux deployment's origin — the tenant's stored value, or the env default. */
function hauxOriginFor(fallbackOrigin?: string): string {
  if (fallbackOrigin) return fallbackOrigin.replace(/\/+$/, '');
  const envOrigin = (process.env.HAUX_ORIGIN || '').trim().replace(/\/+$/, '');
  if (envOrigin) return envOrigin;
  throw new Stage7Error(
    'No Haux origin configured: save a Haux connection first, or set HAUX_ORIGIN',
    400,
  );
}

/**
 * SSRF guard (OD-54 rework F3, extended by follow-up F8): a tenant-supplied
 * origin is used with the tenant's registration token in the Authorization
 * header and run metadata in the body — an attacker-chosen host would receive
 * both. Restrict origins to https (or http on loopback for local/self-hosted
 * Haux) and refuse private-network targets — IP literals and resolved
 * hostnames alike — unless they are the deployment's own default.
 */
export async function assertSafeHauxOrigin(rawOrigin: string): Promise<string> {
  const origin = rawOrigin.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Stage7Error('Haux origin must be a valid URL (e.g. https://haux.example.com)', 400);
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Stage7Error('Haux origin must be a bare origin — no path, query, or fragment', 400);
  }
  const loopback = 'localhost' === parsed.hostname
    || parsed.hostname === '127.0.0.1'
    || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(loopback && parsed.protocol === 'http:')) {
    throw new Stage7Error('Haux origin must use https (http is allowed only on localhost)', 400);
  }
  // Private-network literals other than loopback are unreachable in the
  // deployment's own network by design; refuse them as SSRF targets.
  if (!loopback && /^https?:\/\/(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|\[fc|\[fd)/i.test(origin)) {
    throw new Stage7Error('Haux origin must not point into a private network range', 400);
  }
  // F8: internal DNS names (https://vault:4000) pass a literal-only check.
  // Resolve the hostname and refuse anything that answers with a private,
  // reserved, or link-local address — before any Haux call carries the
  // tenant's registration token there.
  if (!loopback && !net.isIP(parsed.hostname)) {
    let addresses: string[];
    try {
      addresses = await resolveHostnameAddresses(parsed.hostname);
    } catch (err) {
      throw new Stage7Error(
        `Haux origin host ${parsed.hostname} does not resolve (${err instanceof Error ? err.message : 'dns failure'})`,
        400,
      );
    }
    if (addresses.some((ip) => isPrivateAddress(ip))) {
      throw new Stage7Error('Haux origin must not point into a private network range', 400);
    }
  }
  return origin;
}

/** Call one of Haux's lifecycle routes with the tenant's registration token. */
async function hauxLifecycleCall(
  origin: string,
  path: string,
  registrationToken: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  // Haux's Fastify rejects a JSON content-type with an empty body
  // (FST_ERR_CTP_EMPTY_JSON_BODY) before the route handler runs, so the
  // header is sent only when a body actually rides along — a bodyless
  // lifecycle call (rotate, revoke) must not declare one (OD-54 QA rework).
  const response = await httpRequest(`${origin}${path}`, {
    method: 'POST',
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      Authorization: `Bearer ${registrationToken}`,
    },
    body: body ? JSON.stringify(body) : undefined,
    timeoutMs: interServiceTimeoutMs(),
  });
  let payload: Record<string, unknown> = {};
  try {
    payload = (await response.json()) as Record<string, unknown>;
  } catch {
    // A body is optional on 204s; an unparseable one is reported by status.
  }
  return { status: response.status, payload };
}

/**
 * The tenant's registration token from the vault. A missing or unreadable
 * token is a configuration error the user can act on (a Haux operator has to
 * mint one), so it is a 409 — not a silent failure.
 */
async function requireRegistrationToken(tenantId: string): Promise<string> {
  const result = await decryptVaultSecret({ byName: HAUX_REGISTRATION_TOKEN_NAME, tenantId });
  if (result.ok && result.plaintext && result.plaintext.trim()) {
    return result.plaintext.trim();
  }
  throw new Stage7Error(
    'No Haux registration credential is stored for this tenant. A Haux operator must mint a registration token (hauxr_…) and it must be saved to the vault first.',
    409,
  );
}

/** Write both vault secrets; throws (502) when the vault refuses. */
async function storeConnectionSecrets(
  tenantId: string,
  hookSecret: string,
  registrationToken: string,
): Promise<void> {
  const hookOk = await upsertVaultSecretByName(HAUX_HOOK_SECRET_NAME, hookSecret, tenantId);
  const tokenOk = await upsertVaultSecretByName(HAUX_REGISTRATION_TOKEN_NAME, registrationToken, tenantId);
  if (!hookOk || !tokenOk) {
    throw new Stage7Error('Vault refused the Haux connection secrets', 502);
  }
}

/** Write the tenant's settings document (the non-secret config). */
async function storeConnectionConfig(
  tenantId: string,
  config: { connectionId: string; hookUrl: string; hauxOrigin?: string },
): Promise<void> {
  const target = new URL('/api/artifacts/documents', artifactsBaseUrl());
  const response = await httpRequest(target.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: HAUX_SETTINGS_DOC_ID,
      tenantId,
      collection: HAUX_SETTINGS_COLLECTION,
      data: config,
    }),
    timeoutMs: interServiceTimeoutMs(),
  });
  if (!response.ok) {
    throw new Stage7Error('Artifacts service refused the Haux connection settings write', 502);
  }
}

/** Delete the tenant's settings document; best-effort (already-removed is fine). */
async function deleteConnectionConfig(tenantId: string): Promise<void> {
  const target = new URL(
    `/api/artifacts/documents/${encodeURIComponent(HAUX_SETTINGS_DOC_ID)}?tenantId=${encodeURIComponent(tenantId)}`,
    artifactsBaseUrl(),
  );
  try {
    const response = await httpRequest(target.toString(), {
      method: 'DELETE',
      timeoutMs: interServiceTimeoutMs(),
    });
    if (!response.ok && response.status !== 404) {
      logger.warn({ tenantId, status: response.status }, 'Haux settings document delete failed');
    }
  } catch (err) {
    logger.warn(
      { tenantId, err: err instanceof Error ? err.message : String(err) },
      'Haux settings document delete failed',
    );
  }
}

const RegisterSchema = z.object({
  /** The tenant's Haux registration token (hauxr_…), minted by a Haux operator. */
  registrationToken: z.string().min(1).max(500),
  /** The Haux deployment's origin, e.g. https://haux.example.com. */
  hauxOrigin: z.string().min(1).max(400),
  /** The backend column name on the Watch. Defaults to "stage7". */
  displayName: z.string().min(1).max(200).default('stage7'),
});

router.post('/connection', asyncHandler(async (req, res) => {
  const tenantId = requestTenantId(req);
  if (!tenantId) {
    throw new Stage7Error('Tenant context is required', 403);
  }
  const body = RegisterSchema.parse(req.body ?? {});
  const origin = await assertSafeHauxOrigin(body.hauxOrigin);

  // Register against Haux first: the minted secret exists only after a
  // successful registration, and a failed registration must not leave a
  // half-saved local record.
  const registration = await hauxLifecycleCall(origin, '/v1/connections', body.registrationToken, {
    displayName: body.displayName,
    ingressPreset: 'agent-hooks',
  });
  if (registration.status !== 201) {
    // A 402 is Haux's deliberate plan-cap refusal (D1): its body names the
    // tenant's plan state, so surface it as such instead of a generic 502
    // that reads as "Haux is down".
    if (registration.status === 402) {
      res.status(402).json({
        error: 'Haux refused the registration: this tenant has reached its plan connection limit',
        code: 'HAUX_PLAN_LIMIT',
        plan: registration.payload.plan ?? null,
      });
      return;
    }
    res.status(registration.status === 401 || registration.status === 403 ? 401 : 502).json({
      error:
        registration.status === 401 || registration.status === 403
          ? 'Haux rejected the registration credential'
          : `Haux registration failed (status ${registration.status})`,
      code: 'HAUX_REGISTRATION_FAILED',
    });
    return;
  }
  const connectionId = typeof registration.payload.connectionId === 'string'
    ? registration.payload.connectionId
    : '';
  const hookSecret = typeof registration.payload.secret === 'string' ? registration.payload.secret : '';
  if (!connectionId || !hookSecret) {
    throw new Stage7Error('Haux registration returned an incomplete connection record', 502);
  }

  await storeConnectionSecrets(tenantId, hookSecret, body.registrationToken);
  const hookUrl = `${origin}/v1/connections/${encodeURIComponent(connectionId)}/hooks`;
  await storeConnectionConfig(tenantId, {
    connectionId,
    hookUrl,
    hauxOrigin: origin,
  });

  // The secret is shown exactly once — in this response, never again (the
  // stored copy lives only in the vault).
  res.status(201).json({ connectionId, hookUrl, hauxOrigin: origin, secret: hookSecret });
}));

router.post('/connection/rotate', asyncHandler(async (req, res) => {
  const tenantId = requestTenantId(req);
  if (!tenantId) {
    throw new Stage7Error('Tenant context is required', 403);
  }
  const config = await readHauxTenantConfig(tenantId);
  if (!config) {
    throw new Stage7Error('No Haux connection is configured for this tenant', 404);
  }
  const registrationToken = await requireRegistrationToken(tenantId);
  const origin = hauxOriginFor(config.hauxOrigin);

  const rotation = await hauxLifecycleCall(
    origin,
    `/v1/connections/${encodeURIComponent(config.connectionId)}/rotate`,
    registrationToken,
  );
  if (rotation.status !== 200 && rotation.status !== 201) {
    res.status(502).json({
      error: `Haux rotation failed (status ${rotation.status})`,
      code: 'HAUX_ROTATION_FAILED',
    });
    return;
  }
  const hookSecret = typeof rotation.payload.secret === 'string' ? rotation.payload.secret : '';
  if (!hookSecret) {
    throw new Stage7Error('Haux rotation returned no new secret', 502);
  }
  const stored = await upsertVaultSecretByName(HAUX_HOOK_SECRET_NAME, hookSecret, tenantId);
  if (!stored) {
    throw new Stage7Error('Vault refused the rotated Haux hook secret', 502);
  }
  // The rotated secret is shown exactly once — in this response, never again.
  res.json({ connectionId: config.connectionId, hookUrl: config.hookUrl, secret: hookSecret });
}));

router.delete('/connection', asyncHandler(async (req, res) => {
  const tenantId = requestTenantId(req);
  if (!tenantId) {
    throw new Stage7Error('Tenant context is required', 403);
  }
  const config = await readHauxTenantConfig(tenantId);
  if (config) {
    // Revoke on the Haux side first: the credential dies and the backend
    // leaves the Watch. A Haux-side failure leaves the local record intact so
    // the user can retry — removal is not silently half-done.
    const registrationToken = await requireRegistrationToken(tenantId);
    const origin = hauxOriginFor(config.hauxOrigin);
    const revoke = await hauxLifecycleCall(
      origin,
      `/v1/connections/${encodeURIComponent(config.connectionId)}/revoke`,
      registrationToken,
    );
    if (revoke.status !== 200 && revoke.status !== 204) {
      res.status(502).json({
        error: `Haux revoke failed (status ${revoke.status})`,
        code: 'HAUX_REVOKE_FAILED',
      });
      return;
    }
  }
  // Local cleanup: the settings document goes, the vault secrets stay until
  // the tenant saves a new connection over them (the registration token is
  // still good for the next registration).
  await deleteConnectionConfig(tenantId);
  res.status(204).send();
}));

/** Whether a connection is configured (never returns secret material). */
router.get('/connection', asyncHandler(async (req, res) => {
  const tenantId = requestTenantId(req);
  if (!tenantId) {
    throw new Stage7Error('Tenant context is required', 403);
  }
  const config = await readHauxTenantConfig(tenantId);
  if (!config) {
    res.json({ configured: false });
    return;
  }
  res.json({
    configured: true,
    connectionId: config.connectionId,
    hookUrl: config.hookUrl,
    hauxOrigin: config.hauxOrigin,
  });
}));

export default router;
