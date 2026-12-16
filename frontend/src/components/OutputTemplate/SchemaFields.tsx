import { type ReactNode } from 'react';
import {
  outputGetSchemaProperties,
  outputGetFieldLabel,
  outputGetFieldDescription,
  ENVELOPE_KEYS,
} from './formatting';
import { outputRenderValue } from './valueRenderer';

interface SchemaFieldsProps {
  data: Record<string, unknown>;
  outputSchema: Record<string, unknown> | undefined;
  fallback: ReactNode;
}

export const SchemaFields = ({ data, outputSchema, fallback }: SchemaFieldsProps): ReactNode => {
  const properties = outputGetSchemaProperties(outputSchema);
  const schemaKeys = Object.keys(properties).filter(
    (k) => !k.startsWith('_') && !ENVELOPE_KEYS.has(k) && data[k] !== undefined,
  );
  if (schemaKeys.length === 0) return fallback;
  return (
    <div className="skill-result success">
      {schemaKeys.map((key) => {
        const fieldSchema = properties[key] || {};
        const label = outputGetFieldLabel(key, fieldSchema);
        const description = outputGetFieldDescription(fieldSchema);
        const value = data[key];
        return (
          <div key={key} className="result-field">
            <strong>{label}</strong>
            {description ? (
              <span className="muted" style={{ display: 'block' }}>
                {description}
              </span>
            ) : null}
            {outputRenderValue(value)}
          </div>
        );
      })}
    </div>
  );
};
