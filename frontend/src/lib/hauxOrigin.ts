import { useEffect, useState } from 'react';
import { withAuthHeaders } from '../utils/api';

/**
 * Where Haux lives, resolved once for every Open-Haux entry point.
 *
 * The stage7→Haux delivery model is a global entry point, not a per-assistant
 * embed: the link opens Haux's Watch at the configured origin. The origin is
 * injected at build time via Vite's `import.meta.env.HAUX_ORIGIN` define
 * (vite.config.ts, dev default http://localhost:5173); a deployment that set
 * nothing gets the dev default, and an explicitly empty value means
 * unconfigured — the entry explains itself rather than pointing nowhere.
 */

export interface HauxOriginResolution {
  /** The validated Haux origin (no trailing slash), or null when unconfigured. */
  origin: string | null;
  /** Deep link to the Watch view, or null when unconfigured. */
  watchUrl: string | null;
}

/** Pure rule: normalize + validate the configured origin, build the watch URL. */
export function resolveHauxOrigin(configured: string | undefined): HauxOriginResolution {
  const origin = (configured ?? '').trim().replace(/\/+$/, '');
  if (origin === '') return { origin: null, watchUrl: null };
  return { origin, watchUrl: `${origin}/?place=watch` };
}

/**
 * The tenant's runtime Haux origin, read once per session from the settings
 * document the Haux-connection card writes (OD-54 D2). The build-time
 * `import.meta.env.HAUX_ORIGIN` define stays as the fallback for deployments
 * that never configure a tenant connection — the pre-OD-54 behavior,
 * unchanged. A failed or unconfigured read resolves to the env define.
 */
let runtimeOriginPromise: Promise<string | undefined> | null = null;

function fetchRuntimeHauxOrigin(): Promise<string | undefined> {
  if (!runtimeOriginPromise) {
    runtimeOriginPromise = (async () => {
      try {
        const res = await fetch('/api/artifacts/documents/search', {
          method: 'POST',
          headers: withAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ collection: 'settings', filter: { id: 'haux/connection' }, limit: 1 }),
        });
        if (!res.ok) return undefined;
        const payload = (await res.json()) as { documents?: Array<{ data?: { hauxOrigin?: unknown } }> };
        const origin = payload.documents?.[0]?.data?.hauxOrigin;
        return typeof origin === 'string' && origin.trim() ? origin.trim() : undefined;
      } catch {
        return undefined;
      }
    })();
  }
  return runtimeOriginPromise;
}

/** Reset the cached runtime-origin read (tests). */
export function resetRuntimeHauxOriginCache(): void {
  runtimeOriginPromise = null;
}

/**
 * React hook: the effective Haux origin — tenant config first, the build-time
 * env define second. Undefined while the runtime read is in flight.
 */
export function useHauxOrigin(): string | undefined {
  const envOrigin = import.meta.env.HAUX_ORIGIN as string | undefined;
  const [runtimeOrigin, setRuntimeOrigin] = useState<string | undefined | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchRuntimeHauxOrigin().then((origin) => {
      if (!cancelled) setRuntimeOrigin(origin ?? null);
    });
    return () => { cancelled = true; };
  }, []);
  // While the runtime read is in flight (null), the env define answers; once
  // it lands, tenant config wins over the define.
  if (runtimeOrigin === null) return envOrigin;
  return runtimeOrigin ?? envOrigin;
}
