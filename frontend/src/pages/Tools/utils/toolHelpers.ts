import type { JsonSchema, Tool } from '../hooks/useTools';
import type { CredentialSource, ToolCredentialSourceInfo } from '../hooks/useToolCredentials';

export type { JsonSchema, Tool };
export type { CredentialSource, ToolCredentialSourceInfo };
export type { ExecutionResult } from '../hooks/useToolExecution';

export type ToolCredentialSource = ToolCredentialSourceInfo;

export type ToolConfigFields = {
  fields: string[];
  required: string[];
  properties: Record<string, JsonSchema>;
};

export type ToolConfigFieldsResult = ToolConfigFields;
export type GetToolConfigFieldsResult = ToolConfigFields;

export type ParseResult<T = JsonSchema> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export type SafeParseJsonResult = ParseResult<JsonSchema>;
export type SafeParseJsonAnyResult = ParseResult<unknown>;

export type AssistantWithTools = {
  id: string;
  name: string;
  tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
  [key: string]: unknown;
};

export type ToolFormState = {
  name: string;
  description: string;
  type: Tool['type'];
  language: string;
  sourceCode: string;
  manifestText: string;
  inputSchemaText: string;
  configSchemaText: string;
  outputSchemaText: string;
  files: File[];
};

export const DEFAULT_SCHEMA: JsonSchema = { type: 'object', properties: {} };

export function safeParseJson(text: string): SafeParseJsonResult {
  if (!text.trim()) return { ok: true, value: { ...DEFAULT_SCHEMA } };
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: 'Must be a JSON object' };
    }
    return { ok: true, value: parsed as JsonSchema };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' };
  }
}

export function safeParseJsonAny(text: string): SafeParseJsonAnyResult {
  if (!text.trim()) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(text);
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' };
  }
}

export function getToolConfigSchema(tool: Tool | null | undefined): JsonSchema | undefined {
  if (!tool) return undefined;
  return (tool.configSchema || (tool.manifest?.configSchema as JsonSchema | undefined)) ?? undefined;
}

export function getToolConfigFields(tool: Tool | null | undefined): ToolConfigFields {
  if (!tool) return { fields: [], required: [], properties: {} };
  const schema = (tool.configSchema || (tool.manifest?.configSchema as JsonSchema | undefined) || {}) as JsonSchema;
  const properties =
    schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
  // Required is declared per-property (required === true), not via a root
  // required array. The root array was removed from all manifests to avoid
  // conflicting state between the two declarations.
  const required = Object.entries(properties)
    .filter(([, property]) => (property as { required?: unknown } | undefined)?.required === true)
    .map(([field]) => field);
  const fields = Object.keys(properties);
  return { fields, required, properties };
}

export const getConfigFields = getToolConfigFields;

export function getToolCredentialSources(tool: Tool | null | undefined): ToolCredentialSourceInfo[] {
  if (!tool) return [];
  // Credential sources are declared inside configSchema.properties. Each
  // property entry carries the vaultSecretId / envVar / configKey metadata
  // inline.
  const { properties } = getToolConfigFields(tool);
  return Object.entries(properties).flatMap(([key, rawSource]) => {
    if (!rawSource || typeof rawSource !== 'object') return [];
    const schema = rawSource as unknown as CredentialSource;
    const sourceLabel = schema.envVar
      ? `environment variable ${schema.envVar}`
      : schema.vaultSecretId
        ? `Vault secret ${schema.vaultSecretId}`
        : schema.configKey
          ? `tool configuration ${schema.configKey}`
          : 'no configured source';
    return [{ key, label: schema.label || key, source: sourceLabel }];
  });
}

export function getInitialInputValues(
  schema?: JsonSchema | Record<string, unknown> | null,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  const properties =
    schema && typeof schema === 'object' && !Array.isArray(schema) &&
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : {};
  for (const [key, raw] of Object.entries(properties)) {
    const field = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    if (field.default !== undefined) {
      values[key] = field.default;
    } else if (field.type === 'boolean') {
      values[key] = false;
    } else if (field.type === 'number' || field.type === 'integer') {
      values[key] = '';
    } else if (field.type === 'array') {
      values[key] = [];
    } else if (field.type === 'object') {
      values[key] = getInitialInputValues(field as JsonSchema);
    } else {
      values[key] = '';
    }
  }
  return values;
}

export function copyToClipboard(text: string): void {
  try {
    void navigator.clipboard?.writeText(text)?.catch(() => undefined);
  } catch {
    return;
  }
}

export function toolCredentialSecretName(toolId: string, field: string): string {
  return `tool:${toolId}:${field}`;
}

export function makeDefaultToolForm(): ToolFormState {
  return {
    name: '',
    description: '',
    type: 'code',
    language: 'javascript',
    sourceCode: '',
    manifestText: '{}',
    inputSchemaText: JSON.stringify(DEFAULT_SCHEMA, null, 2),
    configSchemaText: JSON.stringify(DEFAULT_SCHEMA, null, 2),
    outputSchemaText: JSON.stringify(DEFAULT_SCHEMA, null, 2),
    files: [],
  };
}

export function toolToFormState(tool: Tool | null | undefined): ToolFormState {
  if (!tool) return makeDefaultToolForm();
  return {
    name: tool.name,
    description: tool.description || '',
    type: tool.type,
    language: (tool.manifest?.language as string) || 'javascript',
    sourceCode: (tool.manifest?.sourceCode as string) || '',
    manifestText: JSON.stringify(tool.manifest || {}, null, 2),
    inputSchemaText: JSON.stringify(tool.inputSchema || DEFAULT_SCHEMA, null, 2),
    configSchemaText: JSON.stringify(tool.configSchema || tool.manifest?.configSchema || DEFAULT_SCHEMA, null, 2),
    outputSchemaText: JSON.stringify(tool.outputSchema || DEFAULT_SCHEMA, null, 2),
    files: [],
  };
}
