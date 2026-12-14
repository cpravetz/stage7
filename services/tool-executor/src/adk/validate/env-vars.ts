import type { EnvVarFinding } from './types';

/** Environment variables that are stage7 platform facts, not Assistant facts. */
const PLATFORM_ENV_ALLOWLIST = new Set([
  'NODE_ENV',
  'STORAGE_DIR',
  'ARTIFACTS_URL',
  'PATH',
  'HOME',
  'LANG',
  'TZ',
  'MONGODB_URI',
  'VAULT_ADDR',
  'JWT_SECRET',
]);

const PROCESS_ENV_PATTERN = /process\s*\.\s*env\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*)|\[\s*['"]([^'"]+)['"]\s*\])/g;

export function scanForEnvVars(source: string, file: string): EnvVarFinding[] {
  const findings: EnvVarFinding[] = [];
  const lines = source.split('\n');
  lines.forEach((line, index) => {
    PROCESS_ENV_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PROCESS_ENV_PATTERN.exec(line)) !== null) {
      const name = match[1] ?? match[2];
      if (!name || PLATFORM_ENV_ALLOWLIST.has(name)) continue;
      findings.push({ name, file, line: index + 1 });
    }
  });
  return findings;
}
