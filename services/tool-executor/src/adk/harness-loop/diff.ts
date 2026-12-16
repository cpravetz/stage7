import type { AssistantHarness } from '@stage7/shared';
import { isPlainObject, diffLines } from './utils';

export function diffPaths(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  prefix = '',
): string[] {
  const paths: string[] = [];
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);

  for (const key of keys) {
    const path = prefix ? `${prefix}.${key}` : key;
    const left = before?.[key];
    const right = after?.[key];

    if (left === right) continue;

    if (Array.isArray(left) && Array.isArray(right)) {
      if (JSON.stringify(left) === JSON.stringify(right)) continue;
      const entityPaths = diffEntityArrays(left, right, path);
      paths.push(...(entityPaths.length > 0 ? entityPaths : [path]));
      continue;
    }

    if (isPlainObject(left) && isPlainObject(right)) {
      const nested = diffPaths(left, right, path);
      if (nested.length === 0) paths.push(path);
      else paths.push(...nested);
      continue;
    }

    paths.push(path);
  }

  return paths.sort();
}

export function diffHarness(before: AssistantHarness, after: AssistantHarness): string {
  const beforeLines = JSON.stringify(before ?? {}, null, 2).split('\n');
  const afterLines = JSON.stringify(after ?? {}, null, 2).split('\n');
  return diffLines(beforeLines, afterLines).join('\n');
}


function diffEntityArrays(before: unknown[], after: unknown[], path: string): string[] {
  const keyOf = (entry: unknown): string | undefined => {
    if (!isPlainObject(entry)) return undefined;
    for (const key of ['id', 'skillId']) {
      const value = entry[key];
      if (typeof value === 'string' && value !== '') return value;
    }
    return undefined;
  };

  const beforeKeys = before.map(keyOf);
  const afterKeys = after.map(keyOf);
  if (beforeKeys.some((key) => key === undefined) || afterKeys.some((key) => key === undefined)) {
    return [];
  }

  const beforeMap = new Map(beforeKeys.map((key, index) => [key as string, before[index]]));
  const afterMap = new Map(afterKeys.map((key, index) => [key as string, after[index]]));
  const paths: string[] = [];

  for (const [id, left] of beforeMap) {
    const right = afterMap.get(id);
    if (right === undefined) {
      paths.push(`${path}[${id}]`);
      continue;
    }
    if (JSON.stringify(left) === JSON.stringify(right)) continue;
    paths.push(
      ...diffPaths(
        left as Record<string, unknown>,
        right as Record<string, unknown>,
        `${path}[${id}]`,
      ),
    );
  }

  for (const [id] of afterMap) {
    if (!beforeMap.has(id)) paths.push(`${path}[${id}]`);
  }

  return paths;
}
