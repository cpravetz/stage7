import { Tool } from '../../types';

/**
 * Narrows an arbitrary JSON value to a record, or undefined when it is not a
 * plain object. Used to read configSchema / input / output schemas safely.
 */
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
  return [tool.id, tool.name]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter((value) => value.length > 0)
    .map((value) => `tool:${value}:${credentialKey}`)
    .find((name) => !/[/\\]/.test(name));
}

/** Standard vault secret naming: secret:<credential_key>. */
export function vaultSecretName(credentialKey: string): string {
  return `secret:${credentialKey}`;
}

/** Reads a dotted path out of a plain object, e.g. `cms.apiKey`. */
export function getNestedValue(config: Record<string, unknown> | undefined, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => {
    if (!value || typeof value !== 'object') return undefined;
    return (value as Record<string, unknown>)[key];
  }, config);
}

export function hasValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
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
export function resolveSkillConfig(tool: Tool, input: Record<string, unknown>): Record<string, unknown> {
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
    const nested = getNestedValue(tool.externalConfig as Record<string, unknown> | undefined, spec.configKey);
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
