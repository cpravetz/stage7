import { randomUUID } from 'node:crypto';
import { Tool, CredentialRequest, CredentialRequiredError } from '../../types';
import { credentialProvider, type NamedCredentialSource } from '../CredentialProvider';
import { decryptVaultSecret, ensureVaultSecret } from '../../utils/vaultClient';
import logger from '../../utils/logger';
import { toolBindingSecretName, vaultSecretName } from './config';
import { CredentialEntry, ResolveHints } from './types';
import { resolveSkillConfig } from './config';

/** Returns the credential source spec for a configSchema property, if any. */
export function getCredentialSourceForProperty(
  manifest: Record<string, unknown> | undefined,
  field: string,
): { envVar?: string; configKey?: string; vaultSecretId?: string } | undefined {
  const configSchema = manifest?.configSchema as { properties?: Record<string, Record<string, unknown>> } | undefined;
  const properties = configSchema?.properties ?? {};
  const property = properties[field];
  if (!property || typeof property !== 'object') return undefined;
  const hasCredentialSource = property.vaultSecretId || property.envVar || property.configKey;
  if (!hasCredentialSource) return undefined;
  return {
    vaultSecretId: property.vaultSecretId as string | undefined,
    envVar: property.envVar as string | undefined,
    configKey: property.configKey as string | undefined,
  };
}

/** Standard vault lookup flow for a credential: tool binding first, then shared secret. */
export async function tryResolveFromVault(tool: Tool, credentialKey: string, input?: Record<string, unknown>): Promise<unknown> {
  try {
    const tenantId = (tool as any)?.tenantId || (input as any)?.tenantId || 'system';
    // The tool binding is tried first: it is the entry the operator saved for
    // this tool, and it is the only one that can hold a different value per
    // tool for the same logical key.
    const bindingName = toolBindingSecretName(tool, credentialKey);
    const candidates = [...new Set([
      ...(bindingName ? [bindingName] : []),
      vaultSecretName(credentialKey),
    ])];
    let lastStatus: number | undefined;
    for (const secretName of candidates) {
      const result = await decryptVaultSecret({ byName: secretName });
      if (result.ok && result.plaintext && result.plaintext.trim().length > 0) {
        return result.plaintext;
      }
      lastStatus = result.status;
    }
    if (lastStatus === 404) {
      // Try to ensure/create empty secret
      try {
        await ensureVaultSecret(vaultSecretName(credentialKey), tenantId);
      } catch (err) {
        logger.warn({ err, toolId: tool.id, credentialKey }, 'Failed to ensure secret for credential');
      }
    }
  } catch (err) {
    // A lookup that could not be completed means this field is not known to be
    // configured; the caller treats that as "missing" and the execution is
    // aborted with the actionable configuration error. The vault cause is
    // logged here so an operator outage is not silent.
    logger.warn({ err, toolId: tool.id, credentialKey }, 'Failed to resolve credential from vault');
  }
  return undefined;
}

function buildCredentialEntries(configSchema: { properties?: Record<string, Record<string, unknown>>; required?: string[] } | undefined): CredentialEntry[] {
  const entries: CredentialEntry[] = [];
  const properties = configSchema?.properties ?? {};
  const requiredSet = new Set([
    ...(Array.isArray(configSchema?.required)
      ? configSchema.required.filter((field): field is string => typeof field === 'string')
      : []),
    ...Object.entries(properties)
      .filter(([, schema]) => schema && schema.required === true)
      .map(([field]) => field),
  ]);
  for (const [logicalKey, propertySchema] of Object.entries(properties)) {
    const schema = propertySchema || {};
    // Only properties that declare a vaultSecretId, envVar, or configKey are
    // credentials; the rest are plain operator config.
    const hasCredentialSource = schema.vaultSecretId || schema.envVar || schema.configKey;
    if (!hasCredentialSource) continue;
    entries.push({
      logicalKey,
      label: (schema.label as string) || logicalKey,
      required: requiredSet.has(logicalKey),
      description: typeof schema.description === 'string' ? schema.description : undefined,
      source: {
        vaultSecretId: schema.vaultSecretId as string | undefined,
        envVar: schema.envVar as string | undefined,
        configKey: schema.configKey as string | undefined,
        sensitive: schema.sensitive as boolean | undefined,
      },
    });
  }
  return entries;
}

function buildResolveHints(
  tool: Tool,
  manifest: Record<string, unknown> | undefined,
  credentialEntries: CredentialEntry[],
): (source: NamedCredentialSource) => ResolveHints | undefined {
  // Generated tools often invent a `vaultSecretId` (e.g. "twilio-account-sid")
  // that does not exist while the operator already stored the value under a
  // different name (e.g. "secret:twilio_acct_sid"). Give the provider the tool
  // name, the property's label/description and its logical key so an existing
  // secret can be matched by name instead of prompting for it again.
  const providerName = `${tool.name} ${tool.description} ${tool.id}`.toLowerCase();
  // The capability request recorded at generation time names the provider and
  // the secrets that already existed in the Vault. It is the strongest signal
  // that an invented `vaultSecretId` should map onto one of those entries.
  const recordedRequest = (manifest?.capabilityRequest ?? {}) as Record<string, unknown>;
  const recordedContext = [
    typeof recordedRequest.capability === 'string' ? recordedRequest.capability : '',
    typeof recordedRequest.description === 'string' ? recordedRequest.description : '',
    Array.isArray(recordedRequest.requirements) ? recordedRequest.requirements.join(' ') : '',
    typeof recordedRequest.missionGoal === 'string' ? recordedRequest.missionGoal : '',
  ].join(' ').toLowerCase();
  return (source) => {
    const entry = credentialEntries.find((candidate) => candidate.logicalKey === source.logicalKey);
    if (!entry) return undefined;
    return {
      candidateNames: [
        entry.source.vaultSecretId,
        toolBindingSecretName(tool, entry.logicalKey),
        `secret:${entry.logicalKey}`,
        entry.logicalKey,
      ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0),
      descriptors: [
        entry.logicalKey,
        ...(entry.label ? [entry.label] : []),
        ...(entry.description ? [entry.description] : []),
        providerName,
        recordedContext,
      ],
    };
  };
}

async function applyVaultFallback(
  resolved: Record<string, string | undefined>,
  credentialEntries: CredentialEntry[],
  tool: Tool,
  input: Record<string, unknown>,
): Promise<void> {
  for (const credential of credentialEntries) {
    if (resolved[credential.logicalKey]) continue;
    // The operator may have saved the value under this tool's binding name in
    // Vault (Tools → Configure, or Mission Room's secure form) even though the
    // declared source (invented vaultSecretId, env key, config key) resolves to
    // nothing and no listed secret matched the hints. Read that entry before
    // declaring the credential missing, so "Use values already saved in Vault"
    // satisfies the request.
    const value = await tryResolveFromVault(tool, credential.logicalKey, input);
    if (typeof value === 'string' && value.trim()) resolved[credential.logicalKey] = value;
  }
}

function failOnMissingRequired(
  credentialEntries: CredentialEntry[],
  merged: Record<string, string | undefined>,
  tool: Tool,
  executionId: string | undefined,
): void {
  // All required credential fields (including those backed by envVar / vaultSecretId / configKey)
  // must be resolved before execution can proceed. If any required credential is missing,
  // we throw CredentialRequiredError with the exact missing keys. This is now consistent
  // with validateConfigSchema() which also gates on all required fields.
  const missing = credentialEntries
    .filter((c) => c.required && !merged[c.logicalKey])
    .map((c) => ({
      key: c.logicalKey,
      label: c.label || c.logicalKey,
      source: c.source,
    }));

  if (missing.length > 0) {
    const request: CredentialRequest = {
      executionId: executionId || `exec_${randomUUID()}`,
      idempotencyKey: executionId,
      toolId: tool.id,
      toolName: tool.name,
      missingCredentials: missing,
      message: `Tool "${tool.name}" requires credentials: ${missing.map((m) => m.label).join(', ')}`,
    };
    throw new CredentialRequiredError(request);
  }
}

export async function resolveCredentials(
  tool: Tool,
  _input: Record<string, unknown>,
  executionId?: string,
  pendingCredentialOverrides: Map<string, Record<string, string>> = new Map(),
): Promise<{ resolved: Record<string, string | undefined>; sources: NamedCredentialSource[] }> {
  const manifest = tool.manifest as Record<string, unknown> | undefined;
  // A credential declared with `configKey` resolves against the Skill's own
  // configuration, so the provider needs the resolved values.
  const configuredValues = resolveSkillConfig(tool, _input);
  // Credential sources are now declared inside configSchema.properties. Each
  // property entry carries the vaultSecretId / envVar / configKey / sensitive /
  // label metadata declared inline. `required` is the
  // standard JSON Schema `required` array at the schema root, not a per-property
  // flag — so a tool can declare some credentials required and leave others
  // optional without forcing every field to be filled before Save.
  const configSchema = (tool.configSchema as { properties?: Record<string, Record<string, unknown>>; required?: string[] } | undefined) ?? (manifest?.configSchema as { properties?: Record<string, Record<string, unknown>>; required?: string[] } | undefined);
  const credentialEntries = buildCredentialEntries(configSchema);
  const namedSources: NamedCredentialSource[] = credentialEntries.map((c) => ({
    logicalKey: c.logicalKey,
    vaultSecretId: c.source.vaultSecretId,
    envVar: c.source.envVar,
    configKey: c.source.configKey,
    sensitive: c.source.sensitive,
  }));
  const resolved = await credentialProvider.resolveAll(
    namedSources,
    configuredValues,
    buildResolveHints(tool, manifest, credentialEntries),
  );
  await applyVaultFallback(resolved, credentialEntries, tool, _input);
  const overrides = pendingCredentialOverrides.get(tool.id) || {};
  const merged = { ...resolved, ...overrides };
  failOnMissingRequired(credentialEntries, merged, tool, executionId);
  return { resolved: merged, sources: namedSources };
}
