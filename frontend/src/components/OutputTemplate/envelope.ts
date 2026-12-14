import type { PresentationBlock } from '@stage7/shared';
import { outputGetSchemaProperties, ENVELOPE_KEYS } from './formatting';

export const outputIsPresentationBlock = (value: unknown): value is PresentationBlock => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.body === 'string' && candidate.body.trim() !== '';
};

export const outputCollectPresentation = (value: unknown, depth = 0): PresentationBlock[] => {
  if (depth > 6 || value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    return value.flatMap((item) => outputCollectPresentation(item, depth + 1));
  }
  if (typeof value !== 'object') return [];

  const record = value as Record<string, unknown>;
  const blocks: PresentationBlock[] = [];

  if (outputIsPresentationBlock(record)) {
    blocks.push(record);
    return blocks;
  }
  if (Array.isArray(record.present)) {
    for (const item of record.present) {
      if (outputIsPresentationBlock(item)) blocks.push(item);
    }
  }
  for (const [key, nested] of Object.entries(record)) {
    if (key === 'present') continue;
    if (nested && typeof nested === 'object') {
      blocks.push(...outputCollectPresentation(nested, depth + 1));
    }
  }
  return blocks;
};

export const outputResolvePayload = (
  record: Record<string, unknown>,
  outputSchema: Record<string, unknown> | undefined,
): Record<string, unknown> => {
  const schemaKeys = Object.keys(outputGetSchemaProperties(outputSchema));
  let current: Record<string, unknown> = record;

  for (let depth = 0; depth < 4; depth += 1) {
    const inner = current.data;
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) break;
    const innerRecord = inner as Record<string, unknown>;

    if (schemaKeys.some((key) => key in innerRecord)) return innerRecord;
    const innerKeys = Object.keys(innerRecord);
    const isBareEnvelope = innerKeys.length > 0 && innerKeys.every((key) => ENVELOPE_KEYS.has(key));
    if (!isBareEnvelope) return innerRecord;

    current = innerRecord;
  }

  if (current.data && typeof current.data === 'object' && !Array.isArray(current.data)) {
    return current.data as Record<string, unknown>;
  }
  return current;
};
