/**
 * Deterministic helpers shared by the fold and the engine.
 *
 * The fold must be bit-for-bit reproducible from the log alone, so every
 * derived value (content hashes, region ids) is a pure function of event
 * content — never of insertion order, wall-clock, or object key order.
 */
import { createHash } from 'node:crypto';

/** JSON with sorted object keys — equal content, equal string, equal hash. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** sha256 over the stable serialization — the region contentHash. */
export function contentHash(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

/**
 * Deterministic region id for adapter-ingested regions. Identity is
 * (artifactId, runtimeKey) — design D2 — so re-runs update in place.
 */
export function regionIdFor(artifactId: string, runtimeKey: string): string {
  const h = createHash('sha256').update(`${artifactId}|${runtimeKey}`).digest('hex');
  return `reg_${h.slice(0, 24)}`;
}

/** Index key for the (artifactId, runtimeKey) region identity. */
export function runtimeKeyIndex(artifactId: string, runtimeKey: string): string {
  return `${artifactId}|${runtimeKey}`;
}

/**
 * Deterministic anchor id for run-ingested event records (v0.9 OD-41 D4).
 * Identity is (engagementId, runtimeKey) — the AnchorSchema convention — so
 * a re-dispatch that re-reports the same key updates its anchor in place.
 */
export function anchorIdFor(engagementId: string, runtimeKey: string): string {
  const h = createHash('sha256').update(`${engagementId}|${runtimeKey}`).digest('hex');
  return `anc_${h.slice(0, 24)}`;
}

/** Index key for the (engagementId, runtimeKey) run-event anchor identity. */
export function anchorKeyIndex(engagementId: string, runtimeKey: string): string {
  return `${engagementId}|${runtimeKey}`;
}
