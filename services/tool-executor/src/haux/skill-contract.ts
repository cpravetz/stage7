import type { SchemaRecord, Tool } from '../types';

export interface HauxCapability {
  id: string;
  name: string;
  description?: string;
  enabled?: boolean;
  settingsSchema?: SchemaRecord;
}

export interface HauxAction {
  id: string;
  name: string;
  description?: string;
  toolId?: string;
  inputSchema?: SchemaRecord;
}

const schemaKeys = new Set([
  'type', 'title', 'description', 'properties', 'required', 'default', 'enum',
  'minimum', 'maximum', 'minLength', 'maxLength', 'additionalProperties', 'items', '$schema', '$id',
]);
const stage7Keywords = new Set([
  'format', 'multiline', 'label', 'hint', 'order', 'group', 'examples', 'sensitive', 'isSecret',
  'configKey', 'envVar', 'vaultSecretId', 'minItems', 'maxItems', 'pattern', 'save', 'delete',
]);
const leafTypes = new Set(['string', 'number', 'integer', 'boolean']);
const credentialField = /(?:api[_-]?key|access[_-]?token|api[_-]?token|password|secret|credential|private[_-]?key)/i;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function humanTitle(key: string, title: unknown, description: unknown): string | undefined {
  const raw = typeof title === 'string' && title.trim() ? title.trim() : key;
  const withoutId = raw.replace(/(?:[_\s-]*(?:IDs?|Identifiers?))$/i, '').trim();
  const split = (withoutId || raw).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
  const words = split.replace(/\b(id|ids|identifier|identifiers)\b/gi, '').replace(/\s+/g, ' ').trim();
  if (words) return words.charAt(0).toUpperCase() + words.slice(1);
  if (typeof description === 'string') {
    const match = description.match(/^([A-Za-z][A-Za-z -]{1,35}?)\s+(?:IDs?|identifiers?)\b/i);
    if (match) return match[1];
  }
  return 'Identifier';
}

/** Translate stage7 UI/credential annotations, not arbitrary JSON Schema keywords. */
function schemaNode(value: unknown, path: string, settings: boolean, item = false): SchemaRecord | undefined {
  const source = record(value);
  if (!source) return undefined;
  if (settings && (source.sensitive === true || source.isSecret === true || source.vaultSecretId || source.envVar || source.configKey)) return undefined;
  if (settings && path !== 'root' && credentialField.test(path.split('.').pop() ?? '')) return undefined;
  const out: SchemaRecord = {};
  for (const [key, val] of Object.entries(source)) {
    if (key.startsWith('x-') || stage7Keywords.has(key)) continue;
    if (key === 'properties') {
      const props = record(val);
      if (!props) continue;
      const translated: Record<string, unknown> = {};
      for (const [name, child] of Object.entries(props)) {
        const property = record(child);
        if (settings && (!property || !leafTypes.has(String(property.type)))) continue;
        const next = schemaNode(child, `${path}.${name}`, settings);
        if (next) translated[name] = next;
      }
      out.properties = translated as SchemaRecord['properties'];
    } else if (key === 'items') {
      const next = schemaNode(val, `${path}.items`, settings, true);
      if (next) out.items = next;
    } else if (key === 'type' && Array.isArray(val) && val.length === 2 && val.includes('null')) {
      const type = val.find((entry) => entry !== 'null');
      if (typeof type === 'string') out.type = type;
    } else if (key === 'required' && Array.isArray(val)) {
      out.required = val.filter((name): name is string => typeof name === 'string');
    } else if (key === 'additionalProperties' && typeof val === 'object') {
      const next = schemaNode(val, `${path}.additionalProperties`, settings);
      if (next) out.additionalProperties = next;
    } else if (schemaKeys.has(key)) {
      out[key] = val;
    } else if (key === 'anyOf' && settings) {
      // Haux cannot express alternative required settings; preserve the individual fields, not an invalid constraint.
      continue;
    } else {
      throw new Error(`Unsupported Haux schema keyword at ${path}.${key}`);
    }
  }
  if (out.properties && !out.type) out.type = 'object';
  if (out.type === 'array' && !out.items) return undefined;
  if (settings && out.type === 'object' && !out.properties && path !== 'root') return undefined;
  if (path !== 'root' && !item) {
    const key = path.split('.').pop() ?? '';
    const label = humanTitle(key, out.title, out.description);
    if (label) out.title = label;
  }
  if (out.properties && out.required) {
    const required = out.required.filter((name) => Object.prototype.hasOwnProperty.call(out.properties ?? {}, name));
    if (required.length) out.required = required;
    else delete out.required;
  }
  if (settings && path === 'root') delete out.required;
  return out;
}

export function hauxActionSchema(value: unknown): SchemaRecord | undefined {
  const schema = schemaNode(value, 'root', false);
  if (!schema || schema.type !== 'object') return undefined;
  const properties = schema.properties ?? {};
  if (!Object.keys(properties).length) return { type: 'object', properties: {} };
  if (schema.required) {
    const required = schema.required.filter((key) => Object.prototype.hasOwnProperty.call(properties, key));
    if (required.length) schema.required = required;
    else delete schema.required;
  }
  return schema;
}

export function hauxSettingsSchema(value: unknown): SchemaRecord | undefined {
  const schema = schemaNode(value, 'root', true);
  if (!schema || !Object.keys(schema.properties ?? {}).length) return undefined;
  return schema;
}

export function skillConfigSchema(tool: Tool): unknown {
  if (tool.configSchema && Object.keys(tool.configSchema.properties ?? {}).length) return tool.configSchema;
  return tool.manifest?.configSchema ?? tool.configSchema;
}

export function capabilityFor(tool: Tool, authored?: SchemaRecord): HauxCapability {
  const generic = hauxSettingsSchema(skillConfigSchema(tool));
  const settingsSchema = authored && generic
    ? { type: 'object' as const, properties: { ...generic.properties, ...authored.properties } }
    : authored ?? generic;
  return {
    id: tool.id,
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    enabled: true,
    ...(settingsSchema ? { settingsSchema } : {}),
  };
}

export function actionFor(tool: Tool): HauxAction | undefined {
  if (!tool.id || !tool.inputSchema) return undefined;
  const inputSchema = hauxActionSchema(tool.inputSchema);
  if (!inputSchema) return undefined;
  return {
    id: tool.id, name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    toolId: tool.id, inputSchema,
  };
}

/** Haux's text input for primitive arrays is a comma-separated list (or a JSON array). */
export function coerceActionInput(input: Record<string, unknown>, schema: SchemaRecord | undefined): Record<string, unknown> {
  const properties = schema?.properties ?? {};
  const values = { ...input };
  for (const [key, value] of Object.entries(values)) {
    const property = record(properties[key]);
    if (property?.type === 'array' && typeof value === 'string') {
      if (value.trim().startsWith('[')) {
        const parsed: unknown = JSON.parse(value);
        if (!Array.isArray(parsed)) throw new Error(`${key} must be a list`);
        values[key] = parsed;
      } else if (record(property.items)?.type === 'string') {
        values[key] = value.split(',').map((part) => part.trim()).filter(Boolean);
      } else if (record(property.items)?.type === 'number' || record(property.items)?.type === 'integer') {
        values[key] = value.split(',').map((part) => part.trim()).filter(Boolean).map(Number);
      } else if (record(property.items)?.type === 'boolean') {
        values[key] = value.split(',').map((part) => part.trim()).filter(Boolean).map((part) => {
          if (part !== 'true' && part !== 'false') throw new Error(`${key} must contain true or false`);
          return part === 'true';
        });
      }
    } else if (property?.type === 'object' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
      values[key] = coerceActionInput(value as Record<string, unknown>, property as SchemaRecord);
    }
  }
  return values;
}

/** Validate only the fields actually exposed in a capability's Haux settings. */
export function validateCapabilitySettings(schema: SchemaRecord | undefined, settings: Record<string, unknown>): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (!schema) return { ok: false, error: 'capability does not declare any settings' };
  const properties = schema.properties ?? {};
  for (const [key, value] of Object.entries(settings)) {
    const property = record(properties[key]);
    if (!property) return { ok: false, error: `unknown setting "${key}"` };
    if (property.type === 'boolean' && typeof value !== 'boolean') return { ok: false, error: `setting "${key}" must be true or false` };
    if ((property.type === 'number' || property.type === 'integer') && (typeof value !== 'number' || !Number.isFinite(value) || (property.type === 'integer' && !Number.isInteger(value)))) return { ok: false, error: `setting "${key}" must be a ${property.type === 'integer' ? 'whole ' : ''}number` };
    if (property.type === 'string' && typeof value !== 'string') return { ok: false, error: `setting "${key}" must be text` };
    if (Array.isArray(property.enum) && !property.enum.includes(value)) return { ok: false, error: `setting "${key}" must be one of: ${property.enum.join(', ')}` };
    if (typeof value === 'number' && typeof property.minimum === 'number' && value < property.minimum) return { ok: false, error: `setting "${key}" must be at least ${property.minimum}` };
    if (typeof value === 'number' && typeof property.maximum === 'number' && value > property.maximum) return { ok: false, error: `setting "${key}" must be at most ${property.maximum}` };
  }
  return { ok: true, value: settings };
}
