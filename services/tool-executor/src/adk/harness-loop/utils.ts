import { createHash } from 'node:crypto';
import { HARNESS_LEARNING_METADATA_KEY } from './types';

export const MERGE_BY_ID_KEYS = ['tools', 'skills', 'heuristics', 'subAgents'] as const;

export function readLearningBlock(metadata?: Record<string, unknown>): Record<string, unknown> | undefined {
  const raw = metadata?.[HARNESS_LEARNING_METADATA_KEY];
  return isPlainObject(raw) ? raw : undefined;
}

export function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string' && entry !== '');
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key] as Record<string, unknown>, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function mergeById(
  current: unknown,
  patch: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const base = Array.isArray(current) ? (current as Array<Record<string, unknown>>) : [];
  const out = base.map((entry) => ({ ...entry }));
  for (const entry of patch) {
    const id = typeof entry.id === 'string' ? entry.id : undefined;
    if (id === undefined) {
      out.push({ ...entry });
      continue;
    }
    const index = out.findIndex((existing) => existing.id === id);
    if (index === -1) out.push({ ...entry });
    else out[index] = { ...out[index], ...entry };
  }
  return out;
}

export function entityIdFromPath(path: string): string | undefined {
  const match = /^(?:tools|skills)\[([^\]]+)\]/.exec(path);
  return match ? match[1] : undefined;
}

export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function diffLines(before: string[], after: string[]): string[] {
  if (before.length * after.length > 4_000_000) {
    return [`- ${before.length} line(s) before`, `+ ${after.length} line(s) after`];
  }

  const rows = before.length + 1;
  const cols = after.length + 1;
  const table: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));

  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      table[i][j] =
        before[i] === after[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }

  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      out.push(`  ${before[i]}`);
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      out.push(`- ${before[i]}`);
      i += 1;
    } else {
      out.push(`+ ${after[j]}`);
      j += 1;
    }
  }
  while (i < before.length) {
    out.push(`- ${before[i]}`);
    i += 1;
  }
  while (j < after.length) {
    out.push(`+ ${after[j]}`);
    j += 1;
  }
  return out;
}
