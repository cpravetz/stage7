import { type ReactNode } from 'react';
import { INTERNAL_KEYS, outputHumanizeKey } from './formatting';
import { outputRenderValue } from './valueRenderer';

interface RecordFieldsProps {
  data: Record<string, unknown>;
}

export const RecordFields = ({ data }: RecordFieldsProps): ReactNode => {
  const entries = Object.entries(data).filter(
    ([key, value]) =>
      !key.startsWith('_') &&
      !INTERNAL_KEYS.has(key) &&
      value !== null &&
      value !== undefined,
  );
  if (entries.length === 0) {
    return (
      <div className="skill-result success">
        <span className="muted">Operation completed successfully</span>
      </div>
    );
  }
  return (
    <div className="skill-result success">
      {entries.map(([key, value]) => (
        <div key={key} className="result-field">
          <strong>{outputHumanizeKey(key)}:</strong>{' '}
          {outputRenderValue(value)}
        </div>
      ))}
    </div>
  );
};
