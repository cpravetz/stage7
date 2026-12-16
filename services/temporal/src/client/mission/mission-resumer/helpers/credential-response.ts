import { credentialKeyForMention, COMMON_CREDENTIAL_ALIASES, normalizeSecretName, candidateSecretNames } from './credential-aliases';

export interface CredentialReplyParse {
  values: Record<string, string>;
  unresolved: string[];
}

export function parseCredentialResponse(
  response: string,
  missingCredentials: Array<{ key: string; label: string }>,
): CredentialReplyParse {
  const values: Record<string, string> = {};
  const assigned = new Set<string>();

  const assign = (key: string, value: string) => {
    if (!assigned.has(key)) {
      values[key] = value;
      assigned.add(key);
    }
  };

  const text = response.trim();

  // 1. JSON object fragment: {"key": "value", ...}
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const { key } of missingCredentials) {
        const value = (parsed as Record<string, unknown>)[key];
        if (typeof value === 'string' && value.trim()) assign(key, value);
      }
    }
  } catch {
    // Not JSON; fall through to textual parsing.
  }

  // 2. Explicit secret references: secret:<name>
  for (const match of text.matchAll(/secret:\s*([A-Za-z0-9._-]+)/gi)) {
    const key = credentialKeyForMention(match[1], missingCredentials);
    if (key) assign(key, `secret:${match[1]}`);
  }

  // 3. Vault references: vault://<id>. Unambiguous only when a single
  //    credential is missing; otherwise the reply does not say which key it is for.
  const vaultRefs = [...text.matchAll(/vault:\/\/[A-Za-z0-9._-]+/gi)].map((match) => match[0]);
  if (missingCredentials.length === 1 && vaultRefs.length > 0) {
    assign(missingCredentials[0].key, vaultRefs[0]);
  }

  // 4. key: value / key=value pairs for keys not yet addressed.
  for (const { key } of missingCredentials) {
    if (assigned.has(key)) continue;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(?:^|[\\s,;(>])\\s*${escaped}\\s*[:=]\\s*([^\\s,;}]+)`, 'gi');
    const match = pattern.exec(text);
    if (match && match[1]) assign(key, match[1]);
  }

  // 5. A single missing credential answered with a plain token. An explanatory
  //    sentence is never treated as a secret value.
  if (missingCredentials.length === 1 && assigned.size === 0) {
    const [single] = missingCredentials;
    const token = text.replace(/^["']|["']$/g, '').trim();
    if (
      token
      && !/\s/.test(token)
      && !/^(already|configured|set|done|ready|ok|yes|no|none|null)\b/i.test(token)
    ) {
      assign(single.key, token);
    }
  }

  const unresolved = missingCredentials.map(({ key }) => key).filter((key) => !assigned.has(key));
  return { values, unresolved };
}

export type ParseCredentialResponseFn = typeof parseCredentialResponse;

// Re-export credentialKeyForMention and COMMON_CREDENTIAL_ALIASES from credential-aliases
export { credentialKeyForMention, COMMON_CREDENTIAL_ALIASES, normalizeSecretName, candidateSecretNames } from './credential-aliases';
