import { Stage7Error, httpRequest, interServiceTimeoutMs, logger } from '@stage7/shared';
import { createHmac } from 'node:crypto';

/**
 * Service-token client: mints and caches a bearer token from the auth
 * service's service-account flow (`POST /api/auth/service/auth`).
 *
 * Since PR #121 the vault derives tenant identity from verified bearer tokens
 * only — the client-supplied `X-Tenant-Id` header it used to honor was
 * removed. Every inter-service vault call therefore carries this token as its
 * credential, and the tenant is whatever the service account is registered
 * with, not a caller-supplied value.
 */

/** Tokens are minted with a 1h expiry; re-mint at 50 minutes to stay clear of it. */
const TOKEN_TTL_MS = 50 * 60 * 1000;

export const SERVICE_ID_ENV = 'TOOL_EXECUTOR_SERVICE_ID';
export const SERVICE_API_KEY_ENV = 'TOOL_EXECUTOR_SERVICE_API_KEY';

/**
 * The service key used when no explicit key is configured.
 *
 * Derived from JWT_SECRET, which every service already has, so the auth service
 * and this one agree on the key with no new environment variable: auth seeds
 * the account with the same derivation at startup. An explicit
 * TOOL_EXECUTOR_SERVICE_API_KEY still wins if an operator sets one.
 */
export function derivedServiceApiKey(jwtSecret: string, serviceId: string): string {
  return createHmac('sha256', jwtSecret).update(`stage7-service:${serviceId}`).digest('hex').slice(0, 32);
}

let cached: { token: string; mintedAt: number } | undefined;

/** True when a minted token is still inside its freshness window. */
export function isTokenFresh(
  entry: { mintedAt: number } | undefined,
  now: number = Date.now(),
): boolean {
  return entry !== undefined && now - entry.mintedAt < TOKEN_TTL_MS;
}

/** Strip a single trailing slash so `AUTH_URL=http://auth:4300/` still joins correctly. */
export function authBaseUrl(explicit?: string): string {
  const base = explicit || process.env.AUTH_URL || 'http://auth:4300';
  return base.replace(/\/+$/, '');
}

/**
 * The service identity this process authenticates as. Throws when
 * unconfigured — vault calls must fail loudly rather than silently skip
 * authentication.
 */
export function serviceCredentials(env: NodeJS.ProcessEnv = process.env): { serviceId: string; apiKey: string } {
  const serviceId = env[SERVICE_ID_ENV] || 'tool-executor';
  const apiKey = env[SERVICE_API_KEY_ENV]
    || (env.JWT_SECRET ? derivedServiceApiKey(env.JWT_SECRET, serviceId) : undefined);
  if (!serviceId || !apiKey) {
    // OD-19 D3: typed 503 naming the env VAR NAMES — never any value.
    throw new Stage7Error(
      `JWT_SECRET must be configured (or set ${SERVICE_ID_ENV} and ${SERVICE_API_KEY_ENV}): ` +
      'the tool executor has no service identity; the vault requires service-token authentication',
      503,
    );
  }
  return { serviceId, apiKey };
}

/** Mint a fresh token from the auth service. Throws on any failure. */
export async function mintServiceToken(
  credentials = serviceCredentials(),
  authUrl = authBaseUrl(),
): Promise<string> {
  let response: Awaited<ReturnType<typeof httpRequest>>;
  try {
    response = await httpRequest(`${authUrl}/api/auth/service/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(credentials),
      timeoutMs: interServiceTimeoutMs(),
    });
  } catch (error) {
    logger.error({ err: error instanceof Error ? error.message : String(error) }, 'Service token minting request failed');
    throw new Stage7Error('Service token minting failed', 502);
  }
  if (!response.ok) {
    throw new Stage7Error('Service token minting failed', 502, { status: response.status });
  }
  const data = (await response.json()) as { token?: string };
  if (typeof data.token !== 'string' || data.token.length === 0) {
    throw new Stage7Error('Service token minting returned no token', 502);
  }
  return data.token;
}

/**
 * A valid bearer token, minted on first use and reused until the freshness
 * window expires.
 */
export async function getServiceToken(now: number = Date.now()): Promise<string> {
  if (cached && isTokenFresh(cached, now)) return cached.token;
  const token = await mintServiceToken();
  cached = { token, mintedAt: now };
  return token;
}

/** Drop the cached token — used between tests and after auth changes. */
export function resetServiceTokenCache(): void {
  cached = undefined;
}
