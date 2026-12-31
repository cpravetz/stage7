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

import { Router } from 'express';
import { z } from 'zod';
import {
  asyncHandler,
  describeRequestError,
  httpRequest,
  interServiceTimeoutMs,
  logger,
  requestTenantId,
  requestUserId,
  requireServiceToken,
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
  readHauxHookSecret,
} from '../haux/tenant-config';
import { startHauxChannel, stopHauxChannel, buildDeclaration, publishHauxDeclaration, type BackendDeclaration } from '../haux/adapter';
import { logoutHauxUser, reportHauxUserAuth, validHauxBinding } from '../haux/user-auth';
import { hauxReferenceOwner } from '../haux/user-auth';
import { referenceData } from './tools/referenceData';
import { timingSafeEqual } from 'node:crypto';

const router: Router = Router();
router.use(requireTenantContext());

const hauxTenant = (value: unknown): string | undefined => {
  return typeof value === 'string' && value.trim() && value.length <= 200 ? value.trim() : undefined;
};

/** Public, non-secret origin discovery for a framed backend page, including before login. */
router.get('/auth-origin', asyncHandler(async (req, res) => {
  const tenant = hauxTenant(req.query.hauxTenant);
  if (!tenant) throw new Stage7Error('A Haux tenant is required', 422);
  const config = await readHauxTenantConfig(tenant);
  if (!config?.hauxOrigin) throw new Stage7Error('No Haux connection origin is configured', 404);
  res.set('Cache-Control', 'no-store').json({ origin: assertSafeHauxOrigin(config.hauxOrigin) });
}));

router.get('/reference-data/:sourceId', asyncHandler(async (req, res) => {
  const tenant = hauxTenant(req.query.hauxTenant);
  const authorization = req.headers.authorization;
  const binding = req.headers['x-haux-binding'];
  if (!tenant || typeof authorization !== 'string' || !authorization.startsWith('Bearer ') || !validHauxBinding(binding)) {
    throw new Stage7Error('A Haux connection key and signed-in backend binding are required', 401);
  }
  const config = await readHauxTenantConfig(tenant);
  const secret = await readHauxHookSecret(tenant);
  const supplied = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(secret || '');
  if (!config || !secret || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new Stage7Error('Invalid Haux connection key', 401);
  }
  const owner = hauxReferenceOwner(tenant, config.connectionId, binding);
  if (!owner) throw new Stage7Error('A verified stage7 backend session is required', 401);
  const value = (field: unknown): string | undefined => typeof field === 'string' ? field : undefined;
  res.set('Cache-Control', 'private, no-store').json(await referenceData(req.params.sourceId, owner, tenant,
    value(req.query.workspaceId), value(req.query.filter), value(req.query.valueField)));
}));

const userAuthBody = z.object({ binding: z.string().refine(validHauxBinding).optional() });
const userAuthRoute = (action: 'session' | 'logout') => asyncHandler(async (req, res) => {
  const payload = req.serviceTokenPayload;
  if (!payload || payload.type !== 'user' || !payload.sub || !payload.tenantId || !Number.isFinite(payload.exp)) {
    throw new Stage7Error('A verified stage7 user session is required', 401);
  }
  const requestedTenant = hauxTenant(req.query.hauxTenant);
  if ((requestedTenant && requestedTenant !== payload.tenantId) ||
    (requestTenantId(req) && requestTenantId(req) !== payload.tenantId) ||
    (requestUserId(req) && requestUserId(req) !== payload.sub)) {
    throw new Stage7Error('The stage7 session belongs to another tenant or user', 403);
  }
  const body = userAuthBody.safeParse(req.body);
  if (!body.success || (action === 'session' && !body.data.binding)) {
    throw new Stage7Error('A valid Haux user-auth binding is required', 422);
  }
  if (body.data.binding) {
    await reportHauxUserAuth(payload.tenantId, payload.sub, body.data.binding, action, payload.exp * 1000);
  } else {
    await logoutHauxUser(payload.tenantId, payload.sub);
  }
  res.json({ ok: true });
});

router.post('/user-auth/session', requireServiceToken({ acceptedTypes: ['user'] }), userAuthRoute('session'));
router.post('/user-auth/logout', requireServiceToken({ acceptedTypes: ['user'] }), userAuthRoute('logout'));

/** The Haux deployment's origin — the tenant's stored value only. */
function hauxOriginFor(fallbackOrigin?: string): string {
  if (fallbackOrigin) return fallbackOrigin.replace(/\/+$/, '');
  throw new Stage7Error(
    'No Haux origin is stored for this connection: re-save the Haux connection in Settings to store its origin',
    400,
  );
}

/**
 * Validate the tenant-supplied Haux origin. The integration is runtime: a
 * tenant can point stage7 at any Haux server it can reach, so there is no
 * origin allowlist, private-IP block, or environment-defined host list. The
 * only constraints are URL shape — a bare http/https origin, no path/query/
 * fragment, no embedded credentials. Egress/SSRF policy, if the deployment
 * needs it, belongs in the network layer, not in this app's configuration.
 */
export function assertSafeHauxOrigin(rawOrigin: string): string {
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
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Stage7Error('Haux origin must use http or https', 400);
  }
  if (parsed.username || parsed.password) {
    throw new Stage7Error('Haux origin must not contain credentials', 400);
  }
  return origin;
}

/** Call one of Haux's lifecycle routes with the tenant's registration token.
 * `method` defaults to POST (register/revoke/rotate); the declaration publish
 * uses POST /v1/connections/:id/declaration, the endpoint that accepts
 * userAuth (the adapter-surface PUT /connections/:id/agents does not). */
async function hauxLifecycleCall(
  origin: string,
  path: string,
  registrationToken: string,
  body?: Record<string, unknown>,
  method: 'POST' | 'PUT' = 'POST',
): Promise<{ status: number; payload: Record<string, unknown> }> {
  // Haux's Fastify rejects a JSON content-type with an empty body
  // (FST_ERR_CTP_EMPTY_JSON_BODY) before the route handler runs, so the
  // header is sent only when a body actually rides along — a bodyless
  // lifecycle call (rotate, revoke) must not declare one (OD-54 QA rework).
  let response: Response;
  try {
    response = await httpRequest(`${origin}${path}`, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${registrationToken}`,
      },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs: interServiceTimeoutMs(),
    });
  } catch (err) {
    // A refused/unresolvable origin (for example localhost inside a
    // container, where localhost is the caller itself) currently surfaces
    // as an opaque 500. Make the failure actionable and keep it a 502:
    // the upstream was not reached, so no Haux-side record was created.
    throw new Stage7Error(
      `Could not reach Haux at ${origin}: ${describeRequestError(err)}. ` +
        'Check that the origin is reachable from this service.',
      502,
    );
  }
  let payload: Record<string, unknown> = {};
  try {
    payload = (await response.json()) as Record<string, unknown>;
  } catch {
    // A body is optional on 204s; an unparseable one is reported by status.
  }
  return { status: response.status, payload };
}

/**
 * Publish the full BackendDeclaration (agents, coverage, connectionCommands,
 * userAuth) over the connection key. This is the endpoint that accepts
 * userAuth; the adapter-surface PUT /agents route only carries the agent list.
 * A failure is logged and swallowed by the caller: registration has already
 * put the agents and userAuth on Haux, and the declaration can be republished
 * by the next update without rolling back a live connection.
 */
async function publishDeclaration(
  origin: string,
  connectionId: string,
  hookSecret: string,
  declaration: BackendDeclaration,
): Promise<void> {
  try {
    const result = await publishHauxDeclaration(origin, connectionId, hookSecret, declaration);
    if (result.status !== 200) {
      const detail = typeof result.payload.detail === 'string' ? result.payload.detail : '';
      logger.warn(
        { connectionId, status: result.status, detail },
        'Haux did not accept the stage7 declaration; registration remains active',
      );
    }
  } catch (err) {
    logger.warn(
      { connectionId, err: err instanceof Error ? err.message : String(err) },
      'Could not publish the stage7 declaration; registration remains active',
    );
  }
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
  const declaration = buildDeclaration(undefined, tenantId);

  // Register against Haux first: the minted secret exists only after a
  // successful registration, and a failed registration must not leave a
  // half-saved local record. The registration carries the agent list and the
  // backend-owned auth pages; the full declaration (coverage,
  // connectionCommands) is published immediately after.
  const registration = await hauxLifecycleCall(origin, '/v1/connections', body.registrationToken, {
    displayName: body.displayName,
    ingressPreset: 'agent-hooks',
    agents: declaration.agents,
    userAuth: declaration.userAuth,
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
    if (registration.status === 401) {
      res.status(401).json({
        error: 'Haux rejected the registration credential',
        code: 'HAUX_REGISTRATION_FAILED',
      });
      return;
    }
    if (registration.status === 403) {
      // A 403 can be Haux refusing the credential/tenant or the local Vite
      // dev server rejecting an unlisted Host. Keep the upstream status and
      // point at the common local-dev cause instead of a misleading 401.
      res.status(403).json({
        error:
          'Haux refused the registration (HTTP 403). Check the Haux origin and registration credential.',
        code: 'HAUX_REGISTRATION_FAILED',
      });
      return;
    }
    if (registration.status === 422) {
      res.status(422).json({
        error: 'Haux refused the declaration',
        code: 'HAUX_REGISTRATION_FAILED',
        detail: registration.payload.detail ?? registration.payload.error ?? 'invalid declaration',
      });
      return;
    }
    res.status(502).json({
      error: `Haux registration failed (status ${registration.status})`,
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

  // Open the outbound Haux channel now that the connection is registered.
  // The channel must know the tenant that owns this connection, so a
  // Haux-started run runs (and emits its hooks) under that tenant.
  //
  // Publish the full declaration (including userAuth) before commands can
  // arrive; a refusal here is logged because the registration already carried
  // the agents and auth pages and the connection stays usable.
  await publishDeclaration(origin, connectionId, hookSecret, declaration);
  void startHauxChannel(origin, connectionId, hookSecret, tenantId);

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
  // Reconnect with the new key and re-declare (agents, coverage, connection
  // commands, and the backend-owned sign-in pages) so Haux never serves an
  // old channel secret or a declaration without userAuth after a rotation.
  stopHauxChannel();
  startHauxChannel(origin, config.connectionId, hookSecret, tenantId);
  const published = await publishHauxDeclaration(origin, config.connectionId, hookSecret, buildDeclaration(undefined, tenantId));
  if (published.status !== 200) {
    logger.warn(
      { connectionId: config.connectionId, status: published.status },
      'Declaration republish after rotate failed; the channel is reconnected but the declaration may be stale',
    );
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
  let hauxStillActive = false;
  if (config) {
    // Revoke on the Haux side best-effort: the credential may already be lost
    // (for example a Haux DB refresh wiped tokens). A revoke failure means the
    // Haux-side connection and its credential may still be active — the local
    // record is cleared so the tenant can re-register, but Haux must be told
    // separately to fully remove it.
    try {
      const registrationToken = await requireRegistrationToken(tenantId);
      const origin = hauxOriginFor(config.hauxOrigin);
      const revoke = await hauxLifecycleCall(
        origin,
        `/v1/connections/${encodeURIComponent(config.connectionId)}/revoke`,
        registrationToken,
      );
      if (revoke.status !== 200 && revoke.status !== 204) {
        hauxStillActive = true;
        logger.warn(
          { tenantId, connectionId: config.connectionId, status: revoke.status },
          'Haux revoke failed during connection removal; Haux-side connection may still be active',
        );
      }
    } catch (err) {
      hauxStillActive = true;
      logger.warn(
        { tenantId, err: err instanceof Error ? err.message : String(err) },
        'Haux revoke unreachable during connection removal; Haux-side connection may still be active',
      );
    }
  }
  // Local cleanup: the settings document goes, the vault secrets stay until
  // the tenant saves a new connection over them.
  await deleteConnectionConfig(tenantId);
  if (hauxStillActive) {
    res.status(200).json({
      warning: 'Haux-side connection may still be active. The revocation failed — remove the connection from Haux\u2019s Operations panel (/ops) using the same connection id, or re-register to rotate the credential.',
      connectionId: config ? config.connectionId : undefined,
    });
    return;
  }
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

/** Publish (or update) the full BackendDeclaration on Haux. Uses the
 * connection secret — Haux's POST /v1/connections/:id/declaration is the
 * declaration endpoint keyed on the connection key, not the registration
 * token, and it is the only one that accepts userAuth. Publishes agents,
 * commands, inputSchema/settingsSchema, coverage, connectionCommands and the
 * backend-owned auth pages so Haux knows what stage7 can do, how it starts
 * runs, and where its sign-in/sign-out pages live. */
const publishDeclarationRoute = asyncHandler(async (req, res) => {
  const tenantId = requestTenantId(req);
  if (!tenantId) {
    throw new Stage7Error('Tenant context is required', 403);
  }
  const config = await readHauxTenantConfig(tenantId);
  if (!config) {
    throw new Stage7Error('No Haux connection is configured for this tenant', 404);
  }
  const hookSecret = await readHauxHookSecret(tenantId);
  if (!hookSecret) {
    throw new Stage7Error(
      'The Haux hook secret cannot be read from the vault; the declaration cannot be published',
      409,
    );
  }
  const origin = hauxOriginFor(config.hauxOrigin);
  const declaration = buildDeclaration(undefined, tenantId);

  const declarationResult = await publishHauxDeclaration(origin, config.connectionId, hookSecret, declaration);
  if (declarationResult.status !== 200) {
    res.status(declarationResult.status === 422 ? 422 : 502).json({
      error: `Haux declaration failed (status ${declarationResult.status})`,
      code: 'HAUX_DECLARATION_FAILED',
      ...(declarationResult.payload.detail ? { detail: declarationResult.payload.detail } : {}),
    });
    return;
  }
  res.json({ ok: true, connectionId: config.connectionId });
});

router.put('/connection/agents', publishDeclarationRoute);
router.post('/connection/declaration', publishDeclarationRoute);

export default router;
