import { useEffect, useState } from 'react';
import { sfFetchReferenceItems, sfReferenceRetryConfig, sfSubscribeReferenceInvalidation } from './referenceCache';
import type { SfReferenceItem } from './types';

export interface SfReferenceState {
  loading: boolean;
  items: SfReferenceItem[];
  failed: boolean;
}

const sfEmptyReferenceState: SfReferenceState = { loading: false, items: [], failed: false };

/**
 * Loads a reference picker's items with self-healing retries: fast backoff, then a
 * steady poll, until the source answers or the consumer unmounts. Recovery never
 * waits on the user. Also re-fetches when the reference cache is invalidated (a
 * landed store write elsewhere cleared it), so the picker shows the new record
 * without waiting for a remount or a page reload.
 */
export const useReferenceItems = (sourceId: string, valueField: string, referenceFilter?: string): SfReferenceState => {
  const [state, setState] = useState<SfReferenceState>(sfEmptyReferenceState);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!sourceId) {
      setState(sfEmptyReferenceState);
      return () => { active = false; };
    }
    setState({ loading: true, items: [], failed: false });
    // The picker heals itself: fast backoff, then a steady poll, until the source
    // answers or the form unmounts. Recovery never waits on the user.
    const attemptFetch = (n: number) => {
      void sfFetchReferenceItems(sourceId, valueField, referenceFilter).then((items) => {
        if (!active) return;
        if (items) {
          setState({ loading: false, items, failed: false });
          return;
        }
        // Surface the failure immediately — "couldn't load, retrying" — rather than
        // leaving the user on an indefinite "Loading..." through the backoff waits.
        setState({ loading: false, items: [], failed: true });
        const { delaysMs, pollMs } = sfReferenceRetryConfig;
        const delay = n <= delaysMs.length ? delaysMs[n - 1] : pollMs;
        // A zero delay retries immediately; retries stop only when the backoff list
        // is spent AND polling is disabled (pollMs <= 0).
        if (n > delaysMs.length && pollMs <= 0) return; // polling disabled: terminal failure (tests)
        timer = setTimeout(() => attemptFetch(n + 1), delay);
      });
    };
    attemptFetch(1);
    // A save that just landed elsewhere in the app clears the cache and fires the
    // invalidation listeners — re-fetch now, against the empty cache, so the picker
    // shows the new record without waiting for a remount or a page reload.
    const unsubscribe = sfSubscribeReferenceInvalidation(() => {
      if (active) attemptFetch(1);
    });
    return () => { active = false; if (timer) clearTimeout(timer); unsubscribe(); };
  }, [sourceId, valueField, referenceFilter]);

  return state;
};
