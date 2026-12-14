export const ACRONYMS = new Set([
  'API', 'URL', 'ID', 'JSON', 'HTML', 'SEO', 'CRM', 'HTTP', 'UUID', 'CSV', 'PDF', 'XML', 'RSS', 'SSL', 'TLS',
]);

export const outputHumanizeKey = (key: string): string => {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  return words.map((word) => {
    const upper = word.toUpperCase();
    return ACRONYMS.has(upper) ? upper : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  }).join(' ');
};

export const outputTryParseJson = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

export const outputGetSchemaProperties = (
  schema?: Record<string, unknown>,
): Record<string, Record<string, unknown>> => {
  const properties = schema?.properties;
  return properties && typeof properties === 'object' && !Array.isArray(properties)
    ? properties as Record<string, Record<string, unknown>>
    : {};
};

export const outputGetFieldLabel = (key: string, schema?: Record<string, unknown>): string => {
  if (schema) {
    const label = String(schema.title || schema.label || schema['x-label'] || '');
    if (label) return label;
  }
  return outputHumanizeKey(key);
};

export const outputGetFieldDescription = (schema?: Record<string, unknown>): string => {
  if (!schema) return '';
  return String(schema.description || schema.hint || '');
};

export const outputExtractDisplayMessage = (value: unknown, fallback: string): string => {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') return value.trim() || fallback;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const field of ['message', 'error', 'reason', 'detail', 'description']) {
      const msg = record[field];
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
    }
  }
  return fallback;
};

export const INTERNAL_KEYS = new Set([
  'success', 'status', 'error', 'message', 'exitCode', 'durationMs',
  'mode', 'delegatedTo', 'data', 'output', 'present',
]);

export const ENVELOPE_KEYS = new Set(['success', 'error', 'status', 'message', 'output', 'present']);
