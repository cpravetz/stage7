import { type ReactNode } from 'react';
import { outputHumanizeKey } from './formatting';

export const MAX_RENDER_DEPTH = 5;
export const MAX_ARRAY_ITEMS = 5;
export const MAX_STRING_LENGTH = 200;

export const outputShouldRenderAsList = (obj: Record<string, unknown>): boolean => {
  const entries = Object.entries(obj);
  if (entries.length === 0) return false;

  const numericKeys = entries.every(([k]) => /^[0-9]+$/.test(k));
  if (numericKeys) return true;

  const objectValues = entries.filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v));
  if (objectValues.length >= 2) {
    const keySets = objectValues.map(([, v]) => Object.keys(v as Record<string, unknown>).sort().join('|'));
    const common = keySets.reduce((a, b) => (a === b ? a : ''));
    if (common) return true;
  }
  return false;
};

export const outputRenderValue = (value: unknown, depth = 0): ReactNode => {
  if (value === null || value === undefined) {
    return <span className="muted">—</span>;
  }

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const str = String(value);
    if (typeof value === 'string' && str.length > MAX_STRING_LENGTH) {
      return <span title={str}>{str.slice(0, MAX_STRING_LENGTH)}…</span>;
    }
    return <>{str}</>;
  }

  if (Array.isArray(value)) {
    const items = value as unknown[];
    if (items.length === 0) {
      return <span className="muted">No items</span>;
    }
    const displayed = items.slice(0, MAX_ARRAY_ITEMS);
    return (
      <span>
        <ul className="result-list">
          {displayed.map((item, i) => (
            <li key={i}>{outputRenderValue(item, depth + 1)}</li>
          ))}
        </ul>
        {items.length > MAX_ARRAY_ITEMS && (
          <span className="muted"> +{items.length - MAX_ARRAY_ITEMS} more</span>
        )}
      </span>
    );
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== null && v !== undefined,
    );
    if (entries.length === 0) {
      return <span className="muted">—</span>;
    }
    if (depth >= MAX_RENDER_DEPTH) {
      return (
        <span className="muted">
          {entries.length} propert{entries.length === 1 ? 'y' : 'ies'}
        </span>
      );
    }
    return (
      <div className="result-sub">
        {entries.map(([key, nestedValue]) => (
          <div key={key} className="result-field">
            <span className="muted">{outputHumanizeKey(key)}:</span>{' '}
            {outputRenderValue(nestedValue, depth + 1)}
          </div>
        ))}
      </div>
    );
  }

  return null;
};
