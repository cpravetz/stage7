import { Tool, ToolExecution, SchemaRecord } from '../../types';
import { ensureVaultSecret } from '../../utils/vaultClient';
import logger from '../../utils/logger';
import { getNestedValue, hasValue, toolBindingSecretName, vaultSecretName } from './config';
import { getCredentialSourceForProperty, tryResolveFromVault } from './credentials';

export function isCredentialField(field: string): boolean {
  return ['token', 'accessToken', 'apiKey', 'api_key', 'username', 'password', 'secret', 'clientSecret'].includes(field);
}

export async function isConfigured(tool: Tool, field: string, input: Record<string, unknown>): Promise<boolean> {
  if (field === 'confirmBeforeSend') return true;

  const manifest = tool.manifest as Record<string, unknown> | undefined;
  const externalConfig = tool.externalConfig as Record<string, unknown> | undefined;
  const manifestConfig = manifest?.config as Record<string, unknown> | undefined;
  const directValue = input[field] ?? externalConfig?.[field] ?? manifestConfig?.[field] ?? manifest?.[field];
  if (thisHasValue(directValue)) return true;

  // Try to resolve from vault using the credential's logical key
  const vaultValue = await tryResolveFromVault(tool, field, input);
  if (thisHasValue(vaultValue)) {
    (input as any)[field] = vaultValue;
    return true;
  }

  if (field === 'baseUrl' || field === 'endpoint' || field === 'endpointUrl') {
    const endpoint = manifest?.endpoint as Record<string, unknown> | undefined;
    // The endpoint config field is named by the Skill, so it is resolved from
    // configuration rather than guessed from an environment variable name.
    const endpointConfigKey = manifest?.endpointConfigKey;
    const configEndpoint = typeof endpointConfigKey === 'string' ? getNestedValue(externalConfig, endpointConfigKey) : undefined;
    const val =
      thisHasValue(endpoint?.url) ||
      thisHasValue(endpoint?.path) ||
      thisHasValue(configEndpoint) ||
      thisHasValue(input.endpointUrl) ||
      thisHasValue(input.baseUrl);
    if (val) return true;
    const vaultValue2 = await tryResolveFromVault(tool, field, input);
    if (thisHasValue(vaultValue2)) {
      (input as any)[field] = vaultValue2;
      return true;
    }
    return false;
  }

  if (isCredentialField(field)) {
    const source = getCredentialSourceForProperty(manifest, field);
    // An `envVar` credential source is a deliberate deployment-level binding and
    // is still honoured; a config field is not backed by a guessed env var name.
    const envValue = source?.envVar ? process.env[source.envVar] : undefined;
    const configValue = source?.configKey ? getNestedValue(externalConfig, source.configKey) : undefined;
    if (thisHasValue(envValue) || thisHasValue(configValue)) return true;
    const vaultValue3 = await tryResolveFromVault(tool, field, input);
    if (thisHasValue(vaultValue3)) {
      (input as any)[field] = vaultValue3;
      return true;
    }
    return false;
  }

  // No environment fallback: a required config field counts as configured only
  // when it is actually present in input, the Skill's external configuration,
  // or its manifest config. Deriving an env var name from the field name would
  // make a field silently satisfiable by an unrelated deployment variable.
  const vaultValue4 = await tryResolveFromVault(tool, field, input);
  if (thisHasValue(vaultValue4)) {
    (input as any)[field] = vaultValue4;
    return true;
  }
  return false;
}

export function hasEndpoint(tool: Tool, input: Record<string, unknown>): boolean {
  const manifest = tool.manifest as Record<string, unknown> | undefined;
  const endpoint = manifest?.endpoint as Record<string, unknown> | undefined;
  const externalConfig = tool.externalConfig as Record<string, unknown> | undefined;
  const endpointConfigKey = manifest?.endpointConfigKey;
  // Which config field holds the endpoint is declared by the Skill, so it is
  // looked up by name instead of derived from a process environment variable.
  const configEndpoint = typeof endpointConfigKey === 'string' ? getNestedValue(externalConfig, endpointConfigKey) : undefined;
  return (
    thisHasValue(endpoint?.url) ||
    thisHasValue(endpoint?.path) ||
    thisHasValue(configEndpoint) ||
    thisHasValue(input.endpointUrl) ||
    thisHasValue(input.baseUrl) ||
    thisHasValue(externalConfig?.baseUrl)
  );
}

function thisHasValue(value: unknown): boolean {
  return hasValue(value);
}

function missingConfigurationError(tool: Tool, missing: string[], createdSecrets: string[]): string {
  const prefix = missing.includes('endpoint') ? 'Not connected' : 'Missing required configuration';
  let errorMsg = `${prefix}: ${missing.join(', ')} are not configured for tool '${tool.name}' (${tool.id}).`;
  if (createdSecrets.length > 0) {
    errorMsg += ` Empty secret entries were created in the Vault as '${createdSecrets.join(', ')}'. Go to Tools → ${tool.name} → Configure and set values for: ${missing.join(', ')} (or edit the corresponding secrets in the Vault).`;
  } else {
    errorMsg += ` Go to Tools → ${tool.name} → Configure to set values for: ${missing.join(', ')} (stored in Vault).`;
  }
  return errorMsg;
}

export async function validateConfigSchema(tool: Tool, input: Record<string, unknown>, executionId: string): Promise<ToolExecution | null> {
  const configSchema = tool.configSchema || (tool.manifest?.configSchema as SchemaRecord | undefined);
  // Credential sources are now declared inline on each configSchema property
  // (vaultSecretId / envVar / configKey). A field whose value is supplied
  // through a credential source is resolved at execution time, so it must not
  // be treated as a missing static config value here. Only fields with no
  // declared credential source are validated against input/externalConfig.
  const configProperties = (configSchema?.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
  const credentialBackedFields = new Set(
    Object.entries(configProperties)
      .filter(([, schema]) => schema && (schema.vaultSecretId || schema.envVar || schema.configKey))
      .map(([field]) => field),
  );
  const isExternalAction = tool.manifest?.system !== undefined && tool.manifest?.action !== undefined;
  const required = Array.from(new Set([
    ...(Array.isArray(configSchema?.required)
      ? configSchema.required.filter((field): field is string => typeof field === 'string')
      : []),
    ...Object.entries(configProperties)
      .filter(([, schema]) => schema && schema.required === true)
      .map(([field]) => field),
  ]));
  const missing: string[] = [];
  for (const field of required) {
    if (credentialBackedFields.has(field)) continue;
    const ok = await isConfigured(tool, field, input);
    if (!ok) missing.push(field);
  }

  if (isExternalAction && !hasEndpoint(tool, input) && !missing.includes('endpoint')) {
    missing.push('endpoint');
  }

  if (missing.length === 0) return null;

  // Ensure secrets exist in vault for missing config schema fields. Routed
  // through the canonical vault client so the call carries the service token.
  const tenantId = (input as any)?.tenantId || (tool as any)?.tenantId || 'system';
  const createdSecrets: string[] = [];
  for (const field of missing) {
    try {
      const secretName = vaultSecretName(field);
      const ensured = await ensureVaultSecret(secretName, tenantId);
      if (ensured && !ensured.existed) {
        createdSecrets.push(ensured.name || secretName);
      }
    } catch (err) {
      logger.warn({ err, toolId: tool.id, field }, 'Failed to ensure secret for tool config');
    }
  }

  return {
    executionId,
    toolId: tool.id,
    input,
    error: missingConfigurationError(tool, missing, createdSecrets),
    status: 'failed',
    startedAt: new Date(),
    completedAt: new Date(),
  };
}
