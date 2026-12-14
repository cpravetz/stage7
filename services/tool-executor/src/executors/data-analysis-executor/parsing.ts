import type { Row } from './types';

export const NULLISH = new Set(['', 'null', 'n/a', 'na', 'none', 'undefined', '-']);
export const TRUE_VALUES = new Set(['true', 'yes', 'y', '1']);
export const FALSE_VALUES = new Set(['false', 'no', 'n', '0']);
export const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

export class AnalysisError extends Error {}

export function isNullish(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string' && NULLISH.has(value.trim().toLowerCase())) return true;
  return false;
}

/**
 * RFC 4180 style CSV parser: handles quoted fields containing commas, escaped
 * double quotes (""), and embedded newlines. Ragged rows are preserved as-is
 * by the caller.
 */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  let sawAnyChar = false;

  const pushField = () => {
    row.push(field);
    field = '';
  };
  const pushRow = () => {
    pushField();
    // Skip entirely blank lines.
    if (row.length > 1 || row[0] !== '') {
      rows.push(row);
    }
    row = [];
  };

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
      sawAnyChar = true;
      i++;
      continue;
    }
    if (ch === ',') {
      pushField();
      sawAnyChar = true;
      i++;
      continue;
    }
    if (ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\n') {
      pushRow();
      sawAnyChar = false;
      i++;
      continue;
    }
    field += ch;
    sawAnyChar = true;
    i++;
  }

  if (inQuotes) {
    throw new AnalysisError('CSV parse error: unterminated quoted field');
  }
  if (field !== '' || row.length > 0 || sawAnyChar) {
    pushRow();
  }

  return rows;
}

export function looksLikeCsv(text: string): boolean {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  return firstLine.includes(',');
}

export function coerceCsvValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) return Number(trimmed);
  const lowered = trimmed.toLowerCase();
  if (TRUE_VALUES.has(lowered) || FALSE_VALUES.has(lowered)) return lowered === 'true' || lowered === 'yes' || lowered === 'y' || lowered === '1';
  return raw;
}

export function rowsToRecords(rows: string[][]): Row[] {
  if (rows.length === 0) {
    throw new AnalysisError('Dataset is empty');
  }
  const header = rows[0].map((h, idx) => {
    const name = h.trim();
    return name === '' ? `column_${idx + 1}` : name;
  });
  const seen = new Set<string>();
  for (let i = 0; i < header.length; i++) {
    if (seen.has(header[i])) {
      let suffix = 2;
      while (seen.has(`${header[i]}_${suffix}`)) suffix++;
      header[i] = `${header[i]}_${suffix}`;
    }
    seen.add(header[i]);
  }

  const records: Row[] = [];
  for (let r = 1; r < rows.length; r++) {
    const record: Row = {};
    // Ragged rows are tolerated: short rows get nulls, long rows get extras.
    for (let c = 0; c < header.length; c++) {
      record[header[c]] = c < rows[r].length ? coerceCsvValue(rows[r][c]) : null;
    }
    for (let c = header.length; c < rows[r].length; c++) {
      record[`column_${c + 1}`] = coerceCsvValue(rows[r][c]);
    }
    records.push(record);
  }
  return records;
}

export function parseDataset(dataset: unknown): Row[] {
  if (Array.isArray(dataset)) {
    if (dataset.length === 0) {
      throw new AnalysisError('Dataset array is empty');
    }
    const flat = dataset.every((item) => item === null || typeof item !== 'object' || Array.isArray(item));
    if (flat) {
      throw new AnalysisError('Dataset array must contain objects (records), not primitives');
    }
    return dataset.map((item) => item as Row);
  }

  if (typeof dataset !== 'string') {
    throw new AnalysisError(`Unsupported dataset type '${typeof dataset}'; expected a JSON/CSV string or an array of objects`);
  }

  const text = dataset.trim();
  if (text === '') {
    throw new AnalysisError('Dataset is empty');
  }

  const firstChar = text[0];
  if (firstChar === '[' || firstChar === '{') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new AnalysisError(`JSON parse failed: ${reason}`);
    }
    if (Array.isArray(parsed)) {
      return parseDataset(parsed);
    }
    if (parsed && typeof parsed === 'object') {
      // Accept { rows: [...] } or { data: [...] } shapes.
      const container = parsed as Record<string, unknown>;
      for (const key of ['rows', 'data', 'records', 'items']) {
        if (Array.isArray(container[key])) {
          return parseDataset(container[key]);
        }
      }
      throw new AnalysisError('JSON object must contain a "rows" or "data" array of records');
    }
    throw new AnalysisError('JSON dataset must be an array of objects');
  }

  if (looksLikeCsv(text)) {
    return rowsToRecords(parseCsvRows(text));
  }

  throw new AnalysisError('Unrecognised dataset format: expected JSON (array/object) or CSV text');
}
