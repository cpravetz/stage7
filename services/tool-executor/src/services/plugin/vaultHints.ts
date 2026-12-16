import { logger } from '@stage7/shared';
import { listVaultSecretNames as listVaultSecretNamesFromVault } from '../../utils/vaultClient';

/**
 * Names of secrets already stored in the Vault, so generated tools can bind to
 * real, configured credentials instead of inventing identifiers that resolve to
 * nothing and force a fresh credential prompt for a value the operator already
 * supplied.
 */
export async function listVaultSecretNames(): Promise<string[]> {
  try {
    // A short deadline keeps a slow or absent Vault from delaying generation: the
    // secret list only sharpens the prompt, and generation must not depend on it.
    return await listVaultSecretNamesFromVault(3_000);
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Vault secret listing failed for plugin generation');
    return [];
  }
}

/** Credential-related vault names worth showing the generator, bounded to keep the prompt small. */
export function credentialSecretHint(names: string[], max = 40): string {
  const credentialLike = names.filter((name) => !/^(tool:[^:]+:searxng|eventTypes)/i.test(name));
  if (credentialLike.length === 0) return '';
  return `\nCredentials already stored in the Vault (use these exact names as vaultSecretId when the tool needs them; do not invent new names):\n${credentialLike.slice(0, max).map((name) => `- ${name}`).join('\n')}\n`;
}

