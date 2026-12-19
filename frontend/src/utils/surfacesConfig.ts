// OD-46 Part 2: the external-surface embed address must be a deployment-time
// setting, not a build-time bake (research R8) — the SPA is a static nginx
// image, and a rebuild-per-redeploy of a different surface address is exactly
// what R8 rules out. The SPA loads /config.json from its own origin (nginx
// serves it from the image's config template; dev server serves it via vite's
// middleware if present — absence falls back to the safe default).
//
// The config carries two deployment-level maps, both keyed by surface id:
//   surfaces:   { [surfaceId]: { baseUrl, ... } }   — browser-reachable origins
//   connections: { [binding]: { connectionId } }    — {connectionId} resolution
// No surface id or assistant id is hardcoded here; both maps are data.

export interface SurfaceConfigEntry {
  baseUrl: string;
}

export interface SurfaceConnectionEntry {
  connectionId: string;
}

export interface SurfacesRuntimeConfig {
  surfaces: Record<string, SurfaceConfigEntry>;
  connections: Record<string, SurfaceConnectionEntry>;
}

const DEFAULT_SURFACE_BASE_URL = 'http://localhost:5173';

// Cache after first load: config is deployment-static, not session-varying.
let cached: SurfacesRuntimeConfig | null = null;

export const resetSurfacesConfigCache = (): void => {
  cached = null;
};

export const loadSurfacesConfig = async (): Promise<SurfacesRuntimeConfig> => {
  if (cached) return cached;
  try {
    const res = await fetch('/config.json', { headers: { Accept: 'application/json' } });
    if (res.ok) {
      const data = (await res.json()) as {
        surfaces?: unknown;
        connections?: unknown;
      };
      const surfaces = parseSurfaceMap(data.surfaces);
      const connections = parseConnectionMap(data.connections);
      cached = { surfaces, connections };
      return cached;
    }
    // Non-ok: fall through to the empty default rather than throwing —
    // a missing config must degrade to "no surfaces", never break the app.
  } catch {
    // Network-level failure on a same-origin static asset: use the default.
  }
  cached = { surfaces: {}, connections: {} };
  return cached;
};

function parseSurfaceMap(raw: unknown): Record<string, SurfaceConfigEntry> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, SurfaceConfigEntry> = {};
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const baseUrl = (entry as Record<string, unknown>).baseUrl;
    if (typeof baseUrl === 'string' && baseUrl.trim().length > 0) {
      out[id] = { baseUrl: baseUrl.trim() };
    }
  }
  return out;
}

function parseConnectionMap(raw: unknown): Record<string, SurfaceConnectionEntry> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, SurfaceConnectionEntry> = {};
  for (const [binding, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const connectionId = (entry as Record<string, unknown>).connectionId;
    if (typeof connectionId === 'string' && connectionId.trim().length > 0) {
      out[binding] = { connectionId: connectionId.trim() };
    }
  }
  return out;
}

export const defaultSurfaceBaseUrl = (): string => DEFAULT_SURFACE_BASE_URL;

export interface SurfaceProbeResult {
  available: boolean;
  detail?: string;
}

/**
 * Ask the gateway whether the surface is reachable. This is the
 * backend-proxied probe the surface panel renders from: cross-origin iframe
 * load failure is opaque to the browser (research R7), so reachability is
 * judged by the gateway, whose position on the shared network can actually
 * see it. Liveness only, not auth — a revoked connection still probes
 * reachable (documented honest limitation, OD-46 Part 3).
 */
export const probeSurface = async (
  probePath: string,
  init?: RequestInit,
): Promise<SurfaceProbeResult> => {
  try {
    const res = await fetch(probePath, { headers: { Accept: 'application/json' }, ...init });
    if (!res.ok) return { available: false, detail: `gateway probe returned ${res.status}` };
    const data = (await res.json()) as { surface?: { status?: string; detail?: string | null } };
    const surface = data.surface;
    return {
      available: surface?.status === 'reachable',
      detail: surface?.detail ?? surface?.status,
    };
  } catch (err) {
    return { available: false, detail: err instanceof Error ? err.message : 'probe failed' };
  }
};
