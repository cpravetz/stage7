import { Tool, ToolExecution, CredentialRequest, CredentialRequiredError, SchemaRecord } from '../types';
import logger from '../utils/logger';
import { credentialProvider, NamedCredentialSource } from './CredentialProvider';
import { decryptVaultSecret, ensureVaultSecret } from '../utils/vaultClient';
import { parseToolOutputJson } from '../utils/schemaValidator';
import { randomUUID } from 'node:crypto';

export function schemaRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Vault name of the value an operator saves under Tools → <tool> → Configure and
 * of the value Mission Room's secure form saves (`tool:<toolId>:<key>`). The
 * executor must read the same entry, otherwise "Use values already saved in
 * Vault" cannot satisfy a credential request.
 */
export function toolBindingSecretName(tool: Pick<Tool, 'id' | 'name'>, credentialKey: string): string | undefined {
  // A tool name is a human-readable display name, so prefer the id and fall back
  // to the name; either is a valid vault name once it carries no path separators.
  return [tool.id, tool.name]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter((value) => value.length > 0)
    .map((value) => `tool:${value}:${credentialKey}`)
    .find((name) => !/[/\\]/.test(name));
}

function isVaultSecretProperty(schema: Record<string, unknown>): boolean {
  return schema['x-stage7-secret'] === true || (schema.sensitive === true && schema.format === 'password');
}

export function redactSecrets(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') {
    return secrets.reduce((redacted, secret) => redacted.split(secret).join('[REDACTED]'), value);
  }
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, secrets));
  const record = schemaRecord(value);
  return record ? Object.fromEntries(Object.entries(record).map(([key, item]) => [key, redactSecrets(item, secrets)])) : value;
}

/**
 * Resolves everything a tool needs before it can run: required-config validation,
 * credential lookup (vault / env / config), secret-input hydration, secret-output
 * storage, and the merged Skill config handed to code tools.
 *
 * `pendingCredentialOverrides` is shared by reference with the executor, which owns
 * the lifecycle of those entries (set on submit, cleared after a run).
 */
export class ToolConfigResolver {
  constructor(private readonly pendingCredentialOverrides: Map<string, Record<string, string>>) {}

  private hasValue(value: unknown): boolean {
    return value !== undefined && value !== null && value !== '';
  }

  /**
   * Standard vault secret naming: secret:<credential_key>
   * Credential keys are the logical keys from the tool's configSchema.properties
   * (e.g., "apiKey", "token", "accessToken"). This allows multiple tools to share
   * the same secret without tying it to a specific tool ID.
   */
  private static vaultSecretName(credentialKey: string): string {
    return `secret:${credentialKey}`;
  }

  private async tryResolveFromVault(tool: Tool, credentialKey: string, input?: Record<string, unknown>): Promise<unknown> {
    try {
      const tenantId = (tool as any)?.tenantId || (input as any)?.tenantId || 'system';
      // The tool binding is tried first: it is the entry the operator saved for
      // this tool, and it is the only one that can hold a different value per
      // tool for the same logical key.
      const bindingName = toolBindingSecretName(tool, credentialKey);
      const candidates = [...new Set([
        ...(bindingName ? [bindingName] : []),
        ToolConfigResolver.vaultSecretName(credentialKey),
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
          await ensureVaultSecret(ToolConfigResolver.vaultSecretName(credentialKey), tenantId);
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

  private isCredentialField(field: string): boolean {
    return ['token', 'accessToken', 'apiKey', 'api_key', 'username', 'password', 'secret', 'clientSecret'].includes(field);
  }

  private getNestedValue(config: Record<string, unknown> | undefined, path: string): unknown {
    return path.split('.').reduce<unknown>((value, key) => {
      if (!value || typeof value !== 'object') return undefined;
      return (value as Record<string, unknown>)[key];
    }, config);
  }

  /**
   * Returns the credential source spec for a configSchema property, if any.
   * Credential sources are now declared inline on each configSchema property
   * (vaultSecretId / envVar / configKey).
   */
  private getCredentialSourceForProperty(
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

  private async isConfigured(tool: Tool, field: string, input: Record<string, unknown>): Promise<boolean> {
    if (field === 'confirmBeforeSend') return true;

    const manifest = tool.manifest as Record<string, unknown> | undefined;
    const externalConfig = tool.externalConfig as Record<string, unknown> | undefined;
    const manifestConfig = manifest?.config as Record<string, unknown> | undefined;
    const directValue = input[field] ?? externalConfig?.[field] ?? manifestConfig?.[field] ?? manifest?.[field];
    if (this.hasValue(directValue)) return true;

    // Try to resolve from vault using the credential's logical key
    const vaultValue = await this.tryResolveFromVault(tool, field, input);
    if (this.hasValue(vaultValue)) {
      (input as any)[field] = vaultValue;
      return true;
    }

    if (field === 'baseUrl' || field === 'endpoint' || field === 'endpointUrl') {
      const endpoint = manifest?.endpoint as Record<string, unknown> | undefined;
      // The endpoint config field is named by the Skill, so it is resolved from
      // configuration rather than guessed from an environment variable name.
      const endpointConfigKey = manifest?.endpointConfigKey;
      const configEndpoint = typeof endpointConfigKey === 'string' ? this.getNestedValue(externalConfig, endpointConfigKey) : undefined;
      const val =
        this.hasValue(endpoint?.url) ||
        this.hasValue(endpoint?.path) ||
        this.hasValue(configEndpoint) ||
        this.hasValue(input.endpointUrl) ||
        this.hasValue(input.baseUrl);
      if (val) return true;
      const vaultValue2 = await this.tryResolveFromVault(tool, field, input);
      if (this.hasValue(vaultValue2)) {
        (input as any)[field] = vaultValue2;
        return true;
      }
      return false;
    }

    if (this.isCredentialField(field)) {
      const source = this.getCredentialSourceForProperty(manifest, field);
      // An `envVar` credential source is a deliberate deployment-level binding and
      // is still honoured; a config field is not backed by a guessed env var name.
      const envValue = source?.envVar ? process.env[source.envVar] : undefined;
      const configValue = source?.configKey ? this.getNestedValue(externalConfig, source.configKey) : undefined;
      if (this.hasValue(envValue) || this.hasValue(configValue)) return true;
      const vaultValue3 = await this.tryResolveFromVault(tool, field, input);
      if (this.hasValue(vaultValue3)) {
        (input as any)[field] = vaultValue3;
        return true;
      }
      return false;
    }

    // No environment fallback: a required config field counts as configured only
    // when it is actually present in input, the Skill's external configuration,
    // or its manifest config. Deriving an env var name from the field name would
    // make a field silently satisfiable by an unrelated deployment variable.
    const vaultValue4 = await this.tryResolveFromVault(tool, field, input);
    if (this.hasValue(vaultValue4)) {
      (input as any)[field] = vaultValue4;
      return true;
    }
    return false;
  }

  private hasEndpoint(tool: Tool, input: Record<string, unknown>): boolean {
    const manifest = tool.manifest as Record<string, unknown> | undefined;
    const endpoint = manifest?.endpoint as Record<string, unknown> | undefined;
    const externalConfig = tool.externalConfig as Record<string, unknown> | undefined;
    const endpointConfigKey = manifest?.endpointConfigKey;
    // Which config field holds the endpoint is declared by the Skill, so it is
    // looked up by name instead of derived from a process environment variable.
    const configEndpoint = typeof endpointConfigKey === 'string' ? this.getNestedValue(externalConfig, endpointConfigKey) : undefined;
    return (
      this.hasValue(endpoint?.url) ||
      this.hasValue(endpoint?.path) ||
      this.hasValue(configEndpoint) ||
      this.hasValue(input.endpointUrl) ||
      this.hasValue(input.baseUrl) ||
      this.hasValue(externalConfig?.baseUrl)
    );
  }

  async validateConfigSchema(tool: Tool, input: Record<string, unknown>, executionId: string): Promise<ToolExecution | null> {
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
      const ok = await this.isConfigured(tool, field, input);
      if (!ok) missing.push(field);
    }

    if (isExternalAction && !this.hasEndpoint(tool, input) && !missing.includes('endpoint')) {
      missing.push('endpoint');
    }

    if (missing.length === 0) return null;

    // Ensure secrets exist in vault for missing config schema fields. Routed
    // through the canonical vault client so the call carries the service token.
    const tenantId = (input as any)?.tenantId || (tool as any)?.tenantId || 'system';
    const createdSecrets: string[] = [];
    for (const field of missing) {
      try {
        const secretName = ToolConfigResolver.vaultSecretName(field);
        const ensured = await ensureVaultSecret(secretName, tenantId);
        if (ensured && !ensured.existed) {
          createdSecrets.push(ensured.name || secretName);
        }
      } catch (err) {
        logger.warn({ err, toolId: tool.id, field }, 'Failed to ensure secret for tool config');
      }
    }

    const prefix = isExternalAction ? 'Not connected' : 'Missing required configuration';
    let errorMsg = `${prefix}: ${missing.join(', ')} are not configured for tool '${tool.name}' (${tool.id}).`;
    if (createdSecrets.length > 0) {
      errorMsg += ` Empty secret entries were created in the Vault as '${createdSecrets.join(', ')}'. Go to Tools → ${tool.name} → Configure and set values for: ${missing.join(', ')} (or edit the corresponding secrets in the Vault).`;
    } else {
      errorMsg += ` Go to Tools → ${tool.name} → Configure to set values for: ${missing.join(', ')} (stored in Vault).`;
    }
    return {
      executionId,
      toolId: tool.id,
      input,
      error: errorMsg,
      status: 'failed',
      startedAt: new Date(),
      completedAt: new Date(),
    };
  }

  async resolveCredentials(
    tool: Tool,
    _input: Record<string, unknown>,
    executionId?: string,
  ): Promise<{ resolved: Record<string, string | undefined>; sources: NamedCredentialSource[] }> {
    const manifest = tool.manifest as Record<string, unknown> | undefined;
    // A credential declared with `configKey` resolves against the Skill's own
    // configuration, so the provider needs the resolved values.
    const configuredValues = this.resolveSkillConfig(tool, _input);
    // Credential sources are now declared inside configSchema.properties. Each
    // property entry carries the vaultSecretId / envVar / configKey / sensitive /
    // label metadata declared inline. `required` is the
    // standard JSON Schema `required` array at the schema root, not a per-property
    // flag — so a tool can declare some credentials required and leave others
    // optional without forcing every field to be filled before Save.
    const credentialEntries: Array<{
      logicalKey: string;
      label?: string;
      required: boolean;
      source: { vaultSecretId?: string; envVar?: string; configKey?: string; sensitive?: boolean };
      description?: string;
    }> = [];
    const configSchema = (tool.configSchema as { properties?: Record<string, Record<string, unknown>>; required?: string[] } | undefined) ?? (manifest?.configSchema as { properties?: Record<string, Record<string, unknown>>; required?: string[] } | undefined);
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
      credentialEntries.push({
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

    const namedSources: NamedCredentialSource[] = credentialEntries.map((c) => ({
      logicalKey: c.logicalKey,
      vaultSecretId: c.source.vaultSecretId,
      envVar: c.source.envVar,
      configKey: c.source.configKey,
      sensitive: c.source.sensitive,
    }));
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
    const hintsFor = (entry: typeof credentialEntries[number]) => ({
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
    });
    const resolved = await credentialProvider.resolveAll(
      namedSources,
      configuredValues,
      (source) => {
        const entry = credentialEntries.find((candidate) => candidate.logicalKey === source.logicalKey);
        return entry ? hintsFor(entry) : undefined;
      },
    );
    for (const credential of credentialEntries) {
      if (resolved[credential.logicalKey]) continue;
      // The operator may have saved the value under this tool's binding name in
      // Vault (Tools → Configure, or Mission Room's secure form) even though the
      // declared source (invented vaultSecretId, env key, config key) resolves to
      // nothing and no listed secret matched the hints. Read that entry before
      // declaring the credential missing, so "Use values already saved in Vault"
      // satisfies the request.
      const value = await this.tryResolveFromVault(tool, credential.logicalKey, _input);
      if (typeof value === 'string' && value.trim()) resolved[credential.logicalKey] = value;
    }

    const overrides = this.pendingCredentialOverrides.get(tool.id) || {};
    const merged = { ...resolved, ...overrides };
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

    return { resolved: merged, sources: namedSources };
  }

  async hydrateSecretInputs(tool: Tool, input: Record<string, unknown>, resolvedValues: string[]): Promise<Record<string, unknown>> {
    const hydrate = async (value: unknown, schemaValue: unknown, path: string): Promise<unknown> => {
      const schema = schemaRecord(schemaValue);
      if (!schema) return value;
      if (isVaultSecretProperty(schema)) {
        if (value === undefined || value === null || value === '') return value;
        if (typeof value !== 'string' || !value.startsWith('vault://')) {
          throw new Error(`Secret input "${path}" must contain a Vault reference`);
        }
        const secretId = value.slice('vault://'.length);
        const plaintext = await credentialProvider.resolve({ vaultSecretId: secretId });
        if (plaintext === undefined) {
          throw new Error(`Vault secret for input "${path}" could not be resolved`);
        }
        resolvedValues.push(plaintext);
        return plaintext;
      }

      if (Array.isArray(value) && schema.items) {
        return Promise.all(value.map((item, index) => hydrate(item, schema.items, `${path}[${index}]`)));
      }
      const valueRecord = schemaRecord(value);
      const properties = schemaRecord(schema.properties);
      if (!valueRecord || !properties) return value;
      const hydrated: Record<string, unknown> = { ...valueRecord };
      for (const [key, propertySchema] of Object.entries(properties)) {
        if (Object.prototype.hasOwnProperty.call(valueRecord, key)) {
          hydrated[key] = await hydrate(valueRecord[key], propertySchema, path ? `${path}.${key}` : key);
        }
      }
      return hydrated;
    };

    const schema = schemaRecord(tool.inputSchema);
    const properties = schemaRecord(schema?.properties);
    if (!properties) return input;
    const hydrated: Record<string, unknown> = { ...input };
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(input, key)) {
        hydrated[key] = await hydrate(input[key], propertySchema, key);
      }
    }
    return hydrated;
  }

  async storeSecretOutputs(tool: Tool, output: unknown, tenantId: unknown, resolvedValues: string[]): Promise<unknown> {
    const store = async (value: unknown, schemaValue: unknown, path: string): Promise<unknown> => {
      const schema = schemaRecord(schemaValue);
      if (!schema) return value;
      if (isVaultSecretProperty(schema)) {
        if (value === undefined || value === null || value === '') return value;
        if (typeof value !== 'string' || typeof tenantId !== 'string' || !tenantId) {
          throw new Error(`Secret output "${path}" must be a string and the execution must include a tenantId`);
        }
        resolvedValues.push(value);
        return credentialProvider.storeInVault(value, tenantId, `tool-${tool.id}-${path.replace(/[^a-zA-Z0-9_-]/g, '-')}`);
      }

      if (Array.isArray(value) && schema.items) {
        return Promise.all(value.map((item, index) => store(item, schema.items, `${path}[${index}]`)));
      }
      const valueRecord = schemaRecord(value);
      const properties = schemaRecord(schema.properties);
      if (!valueRecord || !properties) return value;
      const redacted: Record<string, unknown> = { ...valueRecord };
      for (const [key, propertySchema] of Object.entries(properties)) {
        if (Object.prototype.hasOwnProperty.call(valueRecord, key)) {
          redacted[key] = await store(valueRecord[key], propertySchema, path ? `${path}.${key}` : key);
        }
      }
      return redacted;
    };

    const schema = schemaRecord(tool.outputSchema);
    const execution = schemaRecord(output);
    if (execution && typeof execution.output === 'string') {
      const parsedOutput = parseToolOutputJson(execution.output);
      if (parsedOutput !== undefined) {
        const storedOutput = await store(parsedOutput, schema, '');
        return { ...execution, output: JSON.stringify(storedOutput) };
      }
    }
    return store(output, schema, '');
  }

  /**
   * Resolved Skill configuration, using the same precedence as `isConfigured` so
   * the gate and the value a handler reads can never disagree.
   *
   * configSchema used to be a presence check only: the values were validated for
   * existence and then dropped, so a scheduled Skill could declare a required
   * selector (e.g. which genres to monitor) and have no way to read it. That made
   * configSchema indistinguishable from the "schema demands a value the handler
   * never reads" defect. Values declared per-run in `input` still win, because
   * that is how a one-off override has always been expressed.
   */
  resolveSkillConfig(tool: Tool, input: Record<string, unknown>): Record<string, unknown> {
    const manifest = tool.manifest as Record<string, unknown> | undefined;
    const sources: Array<Record<string, unknown> | undefined> = [
      tool.externalConfig as Record<string, unknown> | undefined,
      manifest?.config as Record<string, unknown> | undefined,
    ];
    const config: Record<string, unknown> = {};
    for (const source of sources) {
      if (!source || typeof source !== 'object') continue;
      for (const [key, value] of Object.entries(source)) config[key] = value;
    }
    // Credential config keys are now declared inside configSchema.properties with
    // a `configKey` pointing at a nested path in externalConfig. Read those the
    // same way the credential provider does, so the resolved config matches what
    // the handler will receive.
    const configSchema = (tool.configSchema as { properties?: Record<string, { configKey?: string }> } | undefined) ?? (manifest?.configSchema as { properties?: Record<string, { configKey?: string }> } | undefined);
    const properties = configSchema?.properties ?? {};
    for (const [logicalKey, propertySchema] of Object.entries(properties)) {
      const spec = propertySchema || {};
      if (!spec?.configKey) continue;
      const nested = this.getNestedValue(tool.externalConfig as Record<string, unknown> | undefined, spec.configKey);
      if (nested !== undefined && config[spec.configKey.split('.').pop() as string] === undefined) {
        config[spec.configKey.split('.').pop() as string] = nested;
      }
    }
    // Per-run input fills gaps only. A key the operator declared in configSchema
    // stays operator-owned: input is caller-supplied, so letting it win would let
    // any API caller replace the selector or endpoint that scoped the job. This
    // matches the rule the runtime documents for why config is a separate object
    // from input at all.
    const declared = new Set(
      Object.keys(((tool.configSchema as { properties?: Record<string, unknown> } | undefined) ?? (manifest?.configSchema as { properties?: Record<string, unknown> } | undefined))?.properties ?? {}),
    );
    for (const [key, value] of Object.entries(input)) {
      if (value === undefined) continue;
      if (declared.has(key)) continue;
      // Execution metadata is injected into the input before dispatch so the
      // executors can read it. It is not Skill configuration, so it must not
      // leak into ctx.config (a handler echoing config would otherwise see it).
      if (key === 'executionId' || key === 'idempotencyKey' || key === 'requestId') continue;
      config[key] = value;
    }
    return config;
  }
}