import { httpRequest as sharedHttpRequest, interServiceTimeoutMs as sharedInterServiceTimeoutMs } from '@stage7/shared';
import { candidateSecretNames } from './credential-aliases';

export interface ConfiguredCredentialReferencesOptions {
  candidateNames?: Record<string, string[]>;
  tool?: { id?: string; name?: string };
  headers?: Record<string, string>;
  httpRequest?: typeof sharedHttpRequest;
  interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs;
}

export async function configuredCredentialReferences(
  toolId: string,
  missingCredentials: Array<{ key: string; label: string }>,
  options: ConfiguredCredentialReferencesOptions = {},
): Promise<Record<string, string>> {
  const httpRequest = options.httpRequest ?? sharedHttpRequest;
  const interServiceTimeout = options.interServiceTimeoutMs ?? sharedInterServiceTimeoutMs;
  const vaultUrl = (process.env.VAULT_URL || 'http://vault:4000').replace(/\/+$/, '');
  const references: Record<string, string> = {};
  const unresolved: Array<{ key: string; label: string }> = [];
  const forwardHeaders: Record<string, string> = {};
  if (options.headers) {
    const auth = options.headers.authorization;
    if (typeof auth === 'string' && auth.trim().length > 0) forwardHeaders.authorization = auth;
    const tenant = options.headers['x-stage7-tenant-id'];
    if (typeof tenant === 'string' && tenant.trim().length > 0) forwardHeaders['x-stage7-tenant-id'] = tenant;
  }

  for (const { key, label } of missingCredentials) {
    const candidates = candidateSecretNames(key, options.candidateNames?.[key] ?? [], options.tool);
    let found = false;
    for (const secretName of candidates) {
      let secret: { id?: unknown } | undefined;
      for (const tenantQuery of ['', '?tenantId=system']) {
        const url = new URL(
          `/api/vault/secrets/name/${encodeURIComponent(secretName)}${tenantQuery}`,
          vaultUrl,
        );
        const response = await httpRequest(String(url), { timeoutMs: interServiceTimeout(), headers: forwardHeaders });
        if (!response.ok) continue;
        secret = await response.json() as { id?: unknown };
        break;
      }
      if (!secret) continue;
      if (typeof secret.id !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(secret.id)) continue;
      references[key] = `vault://${secret.id}`;
      found = true;
      break;
    }
    if (!found) unresolved.push({ key, label });
  }

  if (unresolved.length > 0) {
    throw new Error(
      `Could not resolve configured credentials for tool "${toolId}": missing values for `
      + unresolved.map(({ key, label }) => `${key} (${label ?? key})`).join(', ')
      + '. Configure them in Vault/Tools or supply them in your reply.',
    );
  }
  return references;
}

export type ConfiguredCredentialReferencesFn = typeof configuredCredentialReferences;
