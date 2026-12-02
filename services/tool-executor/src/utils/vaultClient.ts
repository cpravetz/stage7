import { Stage7Error, httpRequest, interServiceTimeoutMs, logger } from '@stage7/shared';
import { getServiceToken } from './serviceToken';

/**
 * Canonical vault client: one place for the vault base URL, the tenant
 * convention, and the ensure-on-missing flow. ToolConfig, CredentialProvider,
 * and PluginGenerator all go through this module instead of hand-building
 * fetch URLs.
 *
 * Tenant convention: every call authenticates with the process's service
 * token (see `serviceToken.ts`); the vault derives the tenant from the
 * verified token, so the tenant is no longer a caller-supplied header. The
 * body `tenantId` the ensure/store routes accept is kept as an assertion —
 * a mismatch with the token's tenant is rejected by the vault (403) instead
 * of silently writing into another tenant.
 */

/** Default vault address, identical to the docker-compose service name. */
export const DEFAULT_VAULT_URL = 'http://vault:4000';

/** Resolve the vault base URL from the environment, once per call. */
export function vaultBaseUrl(): string {
  return process.env.VAULT_URL || DEFAULT_VAULT_URL;
}

/**
 * Validate the vault base URL and return it as a URL. Shared by every caller
 * so a misconfigured VAULT_URL fails the same way everywhere.
 */
export function assertVaultBaseUrl(url: string = vaultBaseUrl()): URL {
  let base: URL;
  try {
    base = new URL(url);
  } catch {
    throw new Stage7Error('Vault is unreachable: VAULT_URL is not a valid URL', 502);
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new Stage7Error('Vault is unreachable: VAULT_URL must use http or https', 502);
  }
  if (base.username || base.password) {
    throw new Stage7Error('Vault is unreachable: VAULT_URL must be an HTTP(S) URL without embedded credentials', 502);
  }
  return base;
}

/**
 * The credential convention: the process's service token travels in the
 * Authorization header; the vault resolves the tenant from the verified token.
 */
export async function vaultAuthHeaders(): Promise<Record<string, string>> {
  return { Authorization: `Bearer ${await getServiceToken()}` };
}

/** Extract secret names from a vault listing payload (array or `{ secrets: [...] }`). */
export function parseVaultSecretNames(data: unknown): string[] {
  const list = Array.isArray(data)
    ? data
    : (data && typeof data === 'object' && Array.isArray((data as { secrets?: unknown[] }).secrets)
      ? (data as { secrets: unknown[] }).secrets
      : []);
  return list
    .map((entry) => (entry && typeof entry === 'object' ? (entry as { name?: unknown }).name : undefined))
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
}

/** List secret names visible to the service token. Throws a typed 502 on network failure and non-OK status. */
export async function listVaultSecretNames(timeoutMs?: number): Promise<string[]> {
  let response: Awaited<ReturnType<typeof httpRequest>>;
  try {
    response = await httpRequest(`${vaultBaseUrl()}/api/vault/secrets`, {
      headers: await vaultAuthHeaders(),
      timeoutMs: timeoutMs ?? interServiceTimeoutMs(),
    });
  } catch (error) {
    logger.error({ err: error instanceof Error ? error.message : String(error) }, 'Vault secret listing request failed');
    throw new Stage7Error('Vault is unreachable', 502);
  }
  if (!response.ok) {
    throw new Stage7Error('Vault rejected the credential lookup', 502, { status: response.status });
  }
  return parseVaultSecretNames((await response.json()) as unknown);
}

export interface VaultDecryptResult {
  /** HTTP status of the decrypt request (0 is never used; failures throw). */
  status: number;
  ok: boolean;
  plaintext?: string;
}

/**
 * Decrypt a secret by id or by name. Network failures throw; HTTP outcomes
 * (including 404, which callers may want to pair with `ensureVaultSecret`)
 * are returned so callers can branch on them.
 */
export async function decryptVaultSecret(
  ref: { byId?: string; byName?: string },
): Promise<VaultDecryptResult> {
  const base = assertVaultBaseUrl();
  const target = ref.byId !== undefined
    ? new URL(`/api/vault/secrets/${encodeURIComponent(ref.byId)}/decrypt`, base)
    : new URL(`/api/vault/secrets/name/${encodeURIComponent(ref.byName ?? '')}/decrypt`, base);
  if (target.origin !== base.origin) {
    // Unreachable for the fixed paths above; kept as a guard if path building changes.
    throw new Stage7Error('Vault rejected the credential lookup', 502);
  }
  const response = await httpRequest(target.toString(), { headers: await vaultAuthHeaders(), timeoutMs: interServiceTimeoutMs() });
  if (!response.ok) {
    return { status: response.status, ok: false };
  }
  const data = (await response.json()) as { plaintext?: string };
  return { status: response.status, ok: true, plaintext: data.plaintext };
}

/**
 * Ensure a secret exists (creating it empty when missing). Returns the vault's
 * `{ existed, name }` payload, or undefined on a non-OK response. Network
 * failures throw.
 */
export async function ensureVaultSecret(
  name: string,
  tenantId: string,
  plaintext = '',
): Promise<{ existed?: boolean; name?: string } | undefined> {
  const response = await httpRequest(`${vaultBaseUrl()}/api/vault/secrets/ensure`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await vaultAuthHeaders()) },
    body: JSON.stringify({ name, plaintext, tenantId }),
    timeoutMs: interServiceTimeoutMs(),
  });
  if (!response.ok) return undefined;
  return (await response.json()) as { existed?: boolean; name?: string };
}

/**
 * Store a plaintext secret. Resolves to the vault's secret id. Throws on
 * invalid configuration, non-OK status, or a malformed secret reference.
 */
export async function storeVaultSecret(plaintext: string, tenantId: string, name: string): Promise<{ id: string }> {
  const base = assertVaultBaseUrl();
  const target = new URL('/api/vault/secrets', base);
  let response: Awaited<ReturnType<typeof httpRequest>>;
  try {
    response = await httpRequest(target.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(await vaultAuthHeaders()) },
      body: JSON.stringify({ name, plaintext, tenantId }),
      timeoutMs: interServiceTimeoutMs(),
    });
  } catch (error) {
    logger.error({ err: error instanceof Error ? error.message : String(error) }, 'Vault secret storage request failed');
    throw new Stage7Error('Vault is unreachable', 502);
  }
  if (!response.ok) {
    throw new Stage7Error('Vault rejected the credential lookup', 502, { status: response.status });
  }
  const secret = (await response.json()) as { id?: string };
  if (typeof secret.id !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(secret.id)) {
    throw new Stage7Error('Vault returned an invalid secret reference', 502);
  }
  return { id: secret.id };
}
