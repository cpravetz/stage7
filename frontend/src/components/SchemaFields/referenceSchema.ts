import { sfFormatTextValue, sfHumanizeKey } from './schemaUtils';
import type { SchemaRecord } from './types';

export const sfIsReferenceSchema = (schema?: SchemaRecord): boolean => (
  schema?.format === 'reference' || Boolean(schema?.['x-referenceSource'])
);

export const sfGetReferenceSource = (schema?: SchemaRecord): string => (
  String(schema?.['x-referenceSource'] || '')
);

export const sfGetReferenceSourceLabel = (schema?: SchemaRecord): string => {
  const sourceId = String(schema?.['x-referenceSource'] || '');
  if (schema?.['x-referenceLabel']) {
    return String(schema['x-referenceLabel']);
  }
  if (sourceId) {
    return sfHumanizeKey(sourceId.replace(/-/g, '_'));
  }
  return '';
};

/**
 * Which property of a reference item is written back into the field.
 *
 * Most skills identify a posting by its id, so that is the default. Skills that take a
 * role by name (interview prep, pipeline tracking) declare `x-referenceValueField: 'title'`
 * so picking a job fills the field with the value that field actually expects.
 */
export const sfGetReferenceValueField = (schema?: SchemaRecord): string => (
  String(schema?.['x-referenceValueField'] || 'id')
);

/**
 * An optional narrowing of the fetched set, e.g. `x-referenceFilter: 'type=resume'`.
 * Passed through to the reference-data endpoint as `?filter=`, so a field can offer
 * only the slice of a source that matches what it accepts instead of the whole set.
 */
export const sfGetReferenceFilter = (schema?: SchemaRecord): string | undefined => {
  const filter = schema?.['x-referenceFilter'];
  return filter && typeof filter === 'string' ? filter : undefined;
};

/**
 * The sibling field whose current value narrows the fetched set, e.g.
 * `x-referenceFilterField: 'scriptId'` (OD-25 D6). Where `x-referenceFilter` is a
 * fixed string, this makes the filter follow the form: the picker requests
 * `<field>=<current value>` and re-fetches when the sibling changes, so a
 * characters picker shows only the cast saved for the script the form is for.
 */
export const sfGetReferenceFilterField = (schema?: SchemaRecord): string | undefined => {
  const field = schema?.['x-referenceFilterField'];
  return field && typeof field === 'string' ? field : undefined;
};

export const sfGetReferenceLabel = (key: string, schema?: SchemaRecord): string => (
  String(schema?.['x-referenceLabel'] || schema?.title || schema?.label || key)
);

/**
 * The `?filter=` for a reference field in a live form: the sibling value when
 * `x-referenceFilterField` is declared, otherwise the static `x-referenceFilter`.
 * Internal helper for the field renderer; not part of the public facade.
 */
export const sfResolveReferenceFilter = (schema: SchemaRecord, values: Record<string, unknown>): string | undefined => {
  const filterField = sfGetReferenceFilterField(schema);
  return filterField
    ? `${filterField}=${sfFormatTextValue(values[filterField])}`
    : sfGetReferenceFilter(schema);
};
