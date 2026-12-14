import { CalendarError } from './types';

// ---------------------------------------------------------------------------
// Date handling -- all timestamps are stored and returned as ISO 8601 UTC.
// ---------------------------------------------------------------------------

export function parseDateInput(value: unknown, field: string): Date {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new CalendarError(`${field} is an invalid Date`);
    }
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value);
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CalendarError(`${field} is required and must be an ISO 8601 date string`);
  }
  const ms = Date.parse(value.trim());
  if (Number.isNaN(ms)) {
    throw new CalendarError(`${field} is not a valid date: '${value}'`);
  }
  return new Date(ms);
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

export function toIcsUtc(date: Date): string {
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

export function fromIcsUtc(value: string): Date | null {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value.trim());
  if (!match) {
    const parsed = Date.parse(value.trim());
    return Number.isNaN(parsed) ? null : new Date(parsed);
  }
  const [, y, mo, d, h, mi, s] = match;
  const ms = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h || 0),
    Number(mi || 0),
    Number(s || 0)
  );
  return Number.isNaN(ms) ? null : new Date(ms);
}

export function dtstampDate(value: string): Date {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}
