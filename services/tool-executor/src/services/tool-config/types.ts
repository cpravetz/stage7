/** Declared credential source for a configSchema property (vaultSecretId / envVar / configKey). */
export interface CredentialSourceSpec {
  vaultSecretId?: string;
  envVar?: string;
  configKey?: string;
}

/** A credential declared on a configSchema property, before resolution. */
export interface CredentialEntry {
  logicalKey: string;
  label?: string;
  required: boolean;
  source: CredentialSourceSpec & { sensitive?: boolean };
  description?: string;
}

/** Hints used to match an invented vaultSecretId against an existing vault secret by name. */
export interface ResolveHints {
  candidateNames: string[];
  descriptors: string[];
}
