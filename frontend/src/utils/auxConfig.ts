// OD-39 D1: the AUX embed address must be a deployment-time setting, not a
// build-time bake (research R8) — the SPA is a static nginx image, and a
// rebuild-per-redeploy of a different AUX address is exactly what R8 rules
// out. The SPA loads /config.json from its own origin (nginx serves it from
// the image's config template; dev server serves it via vite's middleware if
// present — absence falls back to the safe default).

export interface AuxConfig {
  auxBaseUrl: string;
}

const DEFAULT_AUX_BASE_URL = 'http://localhost:8787';

// Cache after first load: config is deployment-static, not session-varying.
let cached: AuxConfig | null = null;

export const resetAuxConfigCache = (): void => {
  cached = null;
};

export const getAuxBaseUrlDefault = (): string => DEFAULT_AUX_BASE_URL;

export const loadAuxConfig = async (): Promise<AuxConfig> => {
  if (cached) return cached;
  try {
    const res = await fetch('/config.json', { headers: { Accept: 'application/json' } });
    if (res.ok) {
      const data = (await res.json()) as { auxBaseUrl?: unknown };
      if (typeof data.auxBaseUrl === 'string' && data.auxBaseUrl.trim().length > 0) {
        cached = { auxBaseUrl: data.auxBaseUrl.trim() };
        return cached;
      }
    }
    // Non-ok or malformed: fall through to the default rather than throwing —
    // a missing config must degrade to the default, never break the tab.
  } catch {
    // Network-level failure on a same-origin static asset: use the default.
  }
  cached = { auxBaseUrl: DEFAULT_AUX_BASE_URL };
  return cached;
};

export interface AuxProbeResult {
  available: boolean;
  detail?: string;
}

/**
 * Ask the gateway whether AUX is reachable on mcs_network. This is the
 * backend-proxied probe the AUX tab renders from: cross-origin iframe load
 * failure is opaque to the browser (research R7), so reachability is judged
 * by the gateway, whose position on the shared network can actually see it.
 */
export const probeAux = async (): Promise<AuxProbeResult> => {
  try {
    const res = await fetch('/api/gateway/aux/health', { headers: { Accept: 'application/json' } });
    if (!res.ok) return { available: false, detail: `gateway probe returned ${res.status}` };
    const data = (await res.json()) as { aux?: { status?: string } };
    return { available: data.aux?.status === 'reachable', detail: data.aux?.status };
  } catch (err) {
    return { available: false, detail: err instanceof Error ? err.message : 'probe failed' };
  }
};
