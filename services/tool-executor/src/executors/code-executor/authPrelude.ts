import { logger } from '@stage7/shared';
import fs from 'fs';
import path from 'path';
import { getServiceToken } from '../../utils/serviceToken';

/**
 * The verbatim source of the sandbox auth module.
 *
 * `src/adk/shared/stage7-auth.js` is the single source of truth for the
 * `__resolveAuth` auth-to-header logic; reading it here (the way the
 * stage7-runtime.js copy works, with copy-runtime-assets.js placing it in
 * dist/) keeps the generated prelude byte-identical to the real module instead
 * of maintaining a second, hand-written string copy in this file. Empty when
 * the module is missing — callers must fail the run rather than generate a
 * script whose `__resolveAuth` is undefined.
 */
export function readAuthPreludeSource(): string {
  try {
    const source = fs.readFileSync(path.resolve(__dirname, '../../adk/shared/stage7-auth.js'), 'utf8');
    if (source.trim()) return source;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'stage7-auth.js unreadable; code tools cannot resolve auth');
  }
  return '';
}

/**
 * Mint a per-execution vault service token for the sandbox prelude.
 *
 * The vault authenticates by verified service token, so the sandbox's
 * credential-resolution prelude carries one minted for this execution.
 * A failed mint degrades the vault-backed lookup to empty, the same as
 * a failed vault call inside the prelude.
 */
export async function mintVaultToken(): Promise<string> {
  try {
    return await getServiceToken();
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Vault service token unavailable for sandbox auth resolution');
    return '';
  }
}
