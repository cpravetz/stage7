import { withAuthHeaders } from '../../utils/api';
import type { SfReferenceItem } from './types';

// Fetched reference sets are cached by source so re-rendering a form (or opening a second
// field off the same source) does not re-request them. Each entry carries the time it was
// cached: an EMPTY list is the one value whose staleness is indistinguishable from "no data
// yet" — a save seconds ago changed nothing the cache can see — so an empty entry only
// answers within the TTL below, then expires like a miss.
interface SfReferenceCacheEntry {
  items: SfReferenceItem[];
  cachedAt: number;
}
const sfReferenceCache = new Map<string, SfReferenceCacheEntry>();
const sfReferencePending = new Map<string, Promise<SfReferenceItem[] | null>>();

/** How long a cached empty list may stand in for a real "still empty" answer. */
export const sfReferenceEmptyTtlMs = 15_000;

/**
 * Automatic retry schedule for a failed reference fetch, in milliseconds. A picker
 * whose backend hiccups heals itself: fast backoff attempts first, then a steady
 * poll until the source answers or the form unmounts. Recovery never waits on the
 * user. Tests shorten or zero these to skip the waits.
 */
export const sfReferenceRetryConfig = { delaysMs: [1000, 2000, 4000], pollMs: 15000 };

type SfReferenceInvalidationListener = () => void;
const sfReferenceInvalidationListeners = new Set<SfReferenceInvalidationListener>();

export const sfClearReferenceCache = (): void => {
  sfReferenceCache.clear();
  sfReferencePending.clear();
  for (const listener of [...sfReferenceInvalidationListeners]) listener();
};

/**
 * Subscribe a mounted picker to cache invalidation: when the cache is cleared
 * (a save just landed on the server), the listener fires and the picker re-runs
 * its fetch against the now-empty cache. Returns the unsubscribe function.
 */
export const sfSubscribeReferenceInvalidation = (listener: SfReferenceInvalidationListener): (() => void) => {
  sfReferenceInvalidationListeners.add(listener);
  return () => { sfReferenceInvalidationListeners.delete(listener); };
};

/** A cached entry answers only when it holds data, or an empty one within its TTL. */
const sfCacheEntryFresh = (entry: SfReferenceCacheEntry | undefined): entry is SfReferenceCacheEntry =>
  Boolean(entry && (entry.items.length > 0 || Date.now() - entry.cachedAt < sfReferenceEmptyTtlMs));

const sfFirstString = (record: Record<string, unknown>, keys: string[]): string => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
};

/**
 * Turn a reference payload into picker options.
 *
 * The payload is the shape a reference source endpoint returns: an array of records, or an
 * object wrapping one under `listings` / `items` / `results` / `data`. Each record must yield
 * a value written back into the field, a human label, and — when the record points at a real
 * posting or document — a URL, so the option is also a link the user can open.
 */
export const sfReferenceItemsFrom = (payload: unknown, valueField = 'id'): SfReferenceItem[] => {
  const unwrap = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value;
    if (!value || typeof value !== 'object') return [];
    const record = value as Record<string, unknown>;
    for (const key of ['listings', 'items', 'results', 'options', 'references', 'data']) {
      const nested = record[key];
      if (Array.isArray(nested)) return nested;
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const deeper = unwrap(nested);
        if (deeper.length > 0) return deeper;
      }
    }
    return [];
  };

  const records = unwrap(payload);

  const items: SfReferenceItem[] = [];
  const indexByValue = new Map<string, number>();
  for (const raw of records) {
    if (typeof raw === 'string' || typeof raw === 'number') {
      const scalar = String(raw);
      if (!scalar || indexByValue.has(scalar)) continue;
      indexByValue.set(scalar, items.length);
      items.push({ value: scalar, label: scalar });
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    const value = sfFirstString(record, [valueField, 'id', 'value', 'title', 'name']);
    if (!value) continue;
    const url = sfFirstString(record, ['applyUrl', 'url', 'href', 'link', 'sourceUrl']);
    const safeUrl = /^https?:\/\//i.test(url) ? url : undefined;
    const existing = indexByValue.get(value);
    if (existing !== undefined) {
      // The same posting can arrive twice, one copy carrying a link and one not. Keep the
      // first copy but take the link if only a later one has a usable one, so a posting is
      // never left unopenable because a linkless duplicate came first.
      if (!items[existing].url && safeUrl) items[existing].url = safeUrl;
      continue;
    }
    indexByValue.set(value, items.length);
    const title = sfFirstString(record, ['title', 'label', 'name']) || value;
    const company = sfFirstString(record, ['company', 'organisation', 'organization']);
    const location = sfFirstString(record, ['location']);
    items.push({
      value,
      label: company && company !== title ? title + ' — ' + company : title,
      url: safeUrl,
      detail: location && location !== company ? location : undefined,
    });
  }
  return items;
};

export const sfFetchReferenceItems = async (sourceId: string, valueField = 'id', filter?: string): Promise<SfReferenceItem[] | null> => {
  const cacheKey = sourceId + '::' + valueField + '::' + (filter || '');
  const cached = sfReferenceCache.get(cacheKey);
  if (sfCacheEntryFresh(cached)) return cached.items;
  // A stale-but-present empty entry still blocks re-fetching until replaced: drop it
  // here so a save that just changed the server's answer is seen on the next fetch.
  if (cached) sfReferenceCache.delete(cacheKey);
  const inFlight = sfReferencePending.get(cacheKey);
  if (inFlight) return inFlight;

  const request = (async () => {
    try {
      const url = filter
        ? `/api/tool-executor/tools/reference-data/${encodeURIComponent(sourceId)}?filter=${encodeURIComponent(filter)}`
        : `/api/tool-executor/tools/reference-data/${encodeURIComponent(sourceId)}`;
      const response = await fetch(url, withAuthHeaders());
      if (!response.ok) return null;
      const items = sfReferenceItemsFrom(await response.json(), valueField);
      sfReferenceCache.set(cacheKey, { items, cachedAt: Date.now() });
      return items;
    } catch {
      // A picker that cannot load its options still renders: it falls back to manual entry
      // rather than blocking the whole form. The failure is reported (null) and NOT cached,
      // so a transient backend error does not leave the picker empty until a full reload —
      // the next mount retries.
      return null;
    } finally {
      sfReferencePending.delete(cacheKey);
    }
  })();
  sfReferencePending.set(cacheKey, request);
  return request;
};
