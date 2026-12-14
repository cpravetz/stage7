import type { SchemaRecord } from './types';

export const FIELD_LABEL_MAP: Record<string, string> = {
  operation: 'Action',
  provider: 'Service Provider',
  endpointUrl: 'Service Endpoint',
  baseUrl: 'Service Endpoint',
  apiKey: 'API Key',
  dryRun: 'Preview Mode',
  confirmation: 'Approve & send',
  approved: 'Approve & send',
  // Names the user would not use for the field. Kept here so the schema does not
  // have to carry a display name for every field to read correctly.
  locationMetrics: 'Practice figures by location',
  rows: 'Rows',
  payload: 'Details to send',
  remediation: 'Change to apply',
  focusArea: 'What you need help with',
  executive: 'Person',
  objective: 'What you want to achieve',
  objectiveRow: 'Objective',
  processes: 'Processes',
  processAreas: 'Process areas',
  learner: 'Learner',
  insightData: 'Learner insights',
  courseContext: 'Course context',
  targetRole: 'Target role',
  subject: 'Subject',
  grade: 'Grade level',
};

export const sfGetSchemaProperties = (schema?: SchemaRecord): Record<string, SchemaRecord> => {
  const properties = schema?.properties;
  return properties && typeof properties === 'object' && !Array.isArray(properties)
    ? properties as Record<string, SchemaRecord>
    : {};
};

export const sfGetSchemaTitle = (key: string, schema?: SchemaRecord): string => (
  String(schema?.title || schema?.label || schema?.['x-label'] || schema?.['x-referenceLabel'] || FIELD_LABEL_MAP[key] || sfHumanizeKey(key))
);

export const sfGetSchemaDescription = (schema?: SchemaRecord): string => (
  String(schema?.description || schema?.hint || '')
);

export const sfIsLongTextSchema = (key: string, schema?: SchemaRecord): boolean => (
  schema?.multiline === true ||
  schema?.format === 'long-text' ||
  schema?.format === 'textarea' ||
  /message|prompt|content|description|instructions|text|body|query|keywords|topic|resume/i.test(key) ||
  /prompt|message|content|instructions/i.test(sfGetSchemaDescription(schema))
);

export const sfFormatTextValue = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

export const sfFormatNumberValue = (value: unknown): number | '' => (
  typeof value === 'number' ? value : ''
);

export const sfHumanizeKey = (key: string): string => {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const acronyms = new Set(['API', 'URL', 'ID', 'JSON', 'HTML', 'SEO', 'CRM', 'HTTP', 'UUID', 'CSV', 'PDF', 'XML', 'RSS', 'SSL', 'TLS']);
  return words.map((word) => {
    const upper = word.toUpperCase();
    return acronyms.has(upper) ? upper : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  }).join(' ');
};

/**
 * Fallback label for an enum option that is a bare identifier.
 *
 * Only used when the schema supplies no `{ value, label }` pair. Note that
 * tidying the punctuation is all this does: `eq-assessment` becomes "Eq
 * Assessment", which is not an explanation. A skill whose options need real
 * wording must declare labels in its schema rather than rely on this.
 */
export const sfHumanizeEnumValue = (value: unknown): string => {
  const text = sfFormatTextValue(value);
  if (!text) return '';
  return sfHumanizeKey(text);
};
