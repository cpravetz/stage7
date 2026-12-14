export function normalizeSecretName(name: string): string {
  return name.toLocaleLowerCase().replace(/[^a-z0-9]/g, '');
}

export const COMMON_CREDENTIAL_ALIASES: Record<string, string[]> = {
  apiToken: ['api_token', 'apikey', 'api key', 'access_token', 'accessToken'],
  smtp_host: ['smtp host', 'smtphost', 'smtpHost'],
  smtp_user: ['smtp user', 'smtpuser', 'smtpUser', 'username'],
  smtp_pass: ['smtp pass', 'smtppass', 'smtpPass', 'password', 'pass'],
  token: ['api_token', 'access_token', 'apikey'],
  username: ['user', 'login'],
  password: ['pass', 'pwd'],
};

export function candidateSecretNames(
  key: string,
  extraNames: string[] = [],
  tool?: { id?: string; name?: string },
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (name: string) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  for (const name of extraNames) add(name);
  const toolNames = [tool?.id, tool?.name]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter((value) => value.length > 0)
    .filter((value) => !/[/\\]/.test(value));
  for (const toolName of toolNames) add(`tool:${toolName}:${key}`);
  add(`secret:${key}`);
  add(key);
  const normalizedKey = normalizeSecretName(key);
  if (normalizedKey) {
    const snake = key
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .toLowerCase();
    for (const toolName of toolNames) add(`tool:${toolName}:${snake}`);
  }
  const aliases = COMMON_CREDENTIAL_ALIASES[key];
  if (aliases) for (const alias of aliases) add(alias);
  return out;
}

export function credentialKeyForMention(
  mention: string,
  missingCredentials: Array<{ key: string }>,
): string | undefined {
  const norm = normalizeSecretName(mention);
  for (const { key } of missingCredentials) {
    if (normalizeSecretName(key) === norm) return key;
    const aliases = COMMON_CREDENTIAL_ALIASES[key];
    if (aliases && aliases.some((alias) => normalizeSecretName(alias) === norm)) return key;
  }
  for (const { key } of missingCredentials) {
    const keyNorm = normalizeSecretName(key);
    if (keyNorm && (norm.includes(keyNorm) || keyNorm.includes(norm))) return key;
  }
  return undefined;
}
