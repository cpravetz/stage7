import type { ReactNode } from 'react';
import { sfIsFileUploadSchema } from './fileUpload';
import { SfArrayControl, SfBooleanControl, SfEnumControl, SfFileControl, SfNumberControl, SfTextControl } from './FieldControls';
import { SfReferencePicker } from './ReferencePicker';
import { sfIsReferenceSchema, sfResolveReferenceFilter } from './referenceSchema';
import { sfGetSchemaDescription, sfGetSchemaProperties, sfGetSchemaTitle, sfIsLongTextSchema } from './schemaUtils';
import type { EnumOption, SchemaFieldsProps, SchemaRecord } from './types';

interface SfFieldRowProps {
  schema: SchemaRecord;
  fieldKey: string;
  fieldSchema: SchemaRecord;
  value: unknown;
  values: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
  namePrefix: string;
}

const SfFieldRow = ({ schema, fieldKey: key, fieldSchema, value, values, onChange, namePrefix }: SfFieldRowProps) => {
  const label = sfGetSchemaTitle(key, fieldSchema);
  const description = sfGetSchemaDescription(fieldSchema);
  const fieldId = `${namePrefix}-${key.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const required = Array.isArray(schema.required) && (schema.required as unknown[]).includes(key);
  const controlClass = `skill-control${sfIsLongTextSchema(key, fieldSchema) ? ' skill-control-long' : ''}`;

  let control: ReactNode;
  if (fieldSchema.type === 'boolean') {
    control = <SfBooleanControl fieldId={fieldId} value={value} onChange={(checked) => onChange(key, checked)} />;
  } else if (fieldSchema.type === 'number' || fieldSchema.type === 'integer') {
    control = <SfNumberControl fieldId={fieldId} controlClass={controlClass} value={value} onChange={(next) => onChange(key, next)} />;
  } else if (Array.isArray(fieldSchema.enum)) {
    control = (
      <SfEnumControl
        fieldId={fieldId}
        controlClass={controlClass}
        value={value}
        options={fieldSchema.enum as EnumOption[]}
        onChange={(next) => onChange(key, next)}
      />
    );
  } else if (sfIsReferenceSchema(fieldSchema)) {
    // `x-referenceFilterField` (OD-25 D6): the filter follows a sibling
    // field's live value — the characters picker narrows to the cast of
    // the script the form is for and re-fetches when that script
    // changes. The static `x-referenceFilter` applies when no sibling is
    // declared.
    control = (
      <SfReferencePicker
        fieldId={fieldId}
        schema={fieldSchema}
        multiple={fieldSchema.type === 'array'}
        value={value}
        filter={sfResolveReferenceFilter(fieldSchema, values)}
        onChange={(next) => onChange(key, next)}
      />
    );
  } else if (fieldSchema.type === 'array') {
    control = <SfArrayControl fieldId={fieldId} controlClass={controlClass} value={value} onChange={(next) => onChange(key, next)} />;
  } else if (sfIsFileUploadSchema(fieldSchema)) {
    control = <SfFileControl fieldId={fieldId} controlClass={controlClass} value={value} onChange={(next) => onChange(key, next)} />;
  } else if (fieldSchema.type === 'object' && sfGetSchemaProperties(fieldSchema)) {
    const nestedValues = value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
    control = (
      <div className="skill-nested-fields">
        <SchemaFields
          schema={fieldSchema}
          values={nestedValues}
          onChange={(nestedKey, nestedValue) => onChange(key, { ...nestedValues, [nestedKey]: nestedValue })}
          namePrefix={`${namePrefix}-${key}`}
        />
      </div>
    );
  } else if (fieldSchema.type === 'string' && sfIsLongTextSchema(key, fieldSchema)) {
    control = <SfTextControl fieldId={fieldId} controlClass={controlClass} value={value} multiline onChange={(next) => onChange(key, next)} />;
  } else {
    control = <SfTextControl fieldId={fieldId} controlClass={controlClass} value={value} multiline={false} onChange={(next) => onChange(key, next)} />;
  }

  return (
    <div className="skill-field">
      <div className="skill-field-heading">
        <label htmlFor={fieldId}>{label}{required ? ' *' : ''}</label>
        {description && <span className="skill-field-description">{description}</span>}
      </div>
      {control}
    </div>
  );
};

export const SchemaFields = ({ schema, values, onChange, namePrefix = 'skill-field' }: SchemaFieldsProps) => {
  const properties = sfGetSchemaProperties(schema);
  if (Object.keys(properties).length === 0) return null;

  return (
    <div className="skill-fields">
      {Object.entries(properties).map(([key, rawSchema]) => (
        <SfFieldRow
          key={key}
          schema={schema}
          fieldKey={key}
          fieldSchema={(rawSchema || {}) as SchemaRecord}
          value={values[key]}
          values={values}
          onChange={onChange}
          namePrefix={namePrefix}
        />
      ))}
    </div>
  );
};
