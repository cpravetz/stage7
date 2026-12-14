import { SchemaRecord, SchemaProperty } from '../../types'

export function createSchemaProperty(
  type: SchemaProperty['type'],
  options?: Omit<Partial<SchemaProperty>, 'type'>
): SchemaProperty {
  return { type, ...options }
}

export function createSchemaRecord(
  properties: Record<string, SchemaProperty>,
  options?: { required?: string[]; additionalProperties?: boolean | SchemaProperty }
): SchemaRecord {
  const record: SchemaRecord = {
    type: 'object',
    properties,
  }
  if (options?.required) {
    record.required = options.required
  }
  if (options?.additionalProperties !== undefined) {
    record.additionalProperties = options.additionalProperties
  }
  return record
}

export const SchemaProps = {
  text: (options?: Omit<Partial<SchemaProperty>, 'type'>) =>
    createSchemaProperty('string', options),

  textarea: (options?: Omit<Partial<SchemaProperty>, 'type'>) =>
    createSchemaProperty('string', { multiline: true, ...options }),

  password: (options?: Omit<Partial<SchemaProperty>, 'type'>) =>
    createSchemaProperty('string', { sensitive: true, format: 'password', ...options }),

  email: (options?: Omit<Partial<SchemaProperty>, 'type'>) =>
    createSchemaProperty('string', { format: 'email', ...options }),

  url: (options?: Omit<Partial<SchemaProperty>, 'type'>) =>
    createSchemaProperty('string', { format: 'uri', ...options }),

  number: (options?: Omit<Partial<SchemaProperty>, 'type'>) =>
    createSchemaProperty('number', options),

  integer: (options?: Omit<Partial<SchemaProperty>, 'type'>) =>
    createSchemaProperty('integer', options),

  boolean: (options?: Omit<Partial<SchemaProperty>, 'type'>) =>
    createSchemaProperty('boolean', options),

  select: (enumValues: unknown[], options?: Omit<Partial<SchemaProperty>, 'type' | 'enum'>) =>
    createSchemaProperty('string', { enum: enumValues, ...options }),

  datetime: (options?: Omit<Partial<SchemaProperty>, 'type'>) =>
    createSchemaProperty('string', { format: 'date-time', ...options }),

  reference: (sourceId: string, options?: Omit<Partial<SchemaProperty>, 'type' | 'format' | 'x-referenceSource'>) =>
    createSchemaProperty('string', { format: 'reference', 'x-referenceSource': sourceId, ...options }),

  referenceArray: (sourceId: string, options?: Omit<Partial<SchemaProperty>, 'type' | 'items' | 'format' | 'x-referenceSource'>) =>
    createSchemaProperty('array', { items: { type: 'string' }, format: 'reference', 'x-referenceSource': sourceId, ...options }),

  stringArray: (options?: Omit<Partial<SchemaProperty>, 'type'>) =>
    createSchemaProperty('array', { items: { type: 'string' }, ...options }),

  objectArray: (items: SchemaProperty, options?: Omit<Partial<SchemaProperty>, 'type' | 'items'>) =>
    createSchemaProperty('array', { items, ...options }),

  object: (properties: Record<string, SchemaProperty>, options?: Omit<Partial<SchemaProperty>, 'type'>) =>
    createSchemaProperty('object', { properties, ...options }),
}
