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
