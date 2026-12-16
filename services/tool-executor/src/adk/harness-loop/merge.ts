import type { AssistantHarness } from '@stage7/shared';
import type { HarnessPatch } from './types';
import { MERGE_BY_ID_KEYS, isPlainObject, deepMerge, mergeById } from './utils';

export function mergeHarness(current: AssistantHarness, patch: HarnessPatch): AssistantHarness {
  const merged: Record<string, unknown> = { ...(current as Record<string, unknown>) };

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if ((MERGE_BY_ID_KEYS as readonly string[]).includes(key) && Array.isArray(value)) {
      merged[key] = mergeById(
        (current as Record<string, unknown>)[key],
        value as Array<Record<string, unknown>>,
      );
      continue;
    }
    if (isPlainObject(value) && isPlainObject(merged[key])) {
      merged[key] = deepMerge(merged[key] as Record<string, unknown>, value);
      continue;
    }
    merged[key] = value;
  }

  return merged as AssistantHarness;
}
