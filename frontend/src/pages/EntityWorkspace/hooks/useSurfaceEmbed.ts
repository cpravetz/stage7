import { useCallback, useEffect, useRef, useState } from 'react';
import type { AssistantSurface } from '@stage7/shared';
import { withAuthHeaders } from '../../../utils/api';
import {
  defaultSurfaceBaseUrl,
  loadSurfacesConfig,
  probeSurface,
} from '../../../utils/surfacesConfig';

export type SurfaceProbeStatus = 'loading' | 'available' | 'unavailable';

export interface SurfaceEmbedState {
  status: SurfaceProbeStatus;
  /** Resolved embed URL (null until config loads and the probe passes). */
  embedUrl: string | null;
  /** Standalone URL for the pop-out (null when unavailable). */
  standaloneUrl: string | null;
  detail: string | null;
  recheck: () => void;
}

const PROBE_TIMEOUT_MS = 5000;

/**
 * Resolves a surface's deep-link value template. `{connectionId}` comes from
 * the deployment's connection binding (the `connections` map in /config.json,
 * keyed by the surface's `connection` field) — replacing the retired
 * assistant-id engagement scheme. An unresolvable binding yields null: the
 * panel degrades rather than deep-linking a guessed engagement.
 */
export function resolveDeepLinkValue(
  surface: AssistantSurface,
  connections: Record<string, { connectionId: string }>,
): string | null {
  const template = surface.deepLink?.value;
  if (!template) return null;
  if (!template.includes('{connectionId}')) return template;
  const binding = surface.connection;
  const connectionId = binding ? connections[binding]?.connectionId : undefined;
  if (!connectionId) return null;
  return template.replace('{connectionId}', encodeURIComponent(connectionId));
}

/** Builds the embed and standalone URLs from one runtime base. */
export function buildSurfaceUrls(
  baseUrl: string,
  surface: AssistantSurface,
  deepLinkValue: string | null,
): { embedUrl: string; standaloneUrl: string } {
  const base = `${baseUrl.replace(/\/+$/, '')}/`;
  const params = new URLSearchParams({ ...(surface.embed?.params ?? {}) });
  if (surface.deepLink && deepLinkValue) {
    params.set(surface.deepLink.param, deepLinkValue);
  }
  const query = params.toString();
  return {
    embedUrl: `${base}?${query}`,
    standaloneUrl: `${base}?${new URLSearchParams(
      Object.entries(Object.fromEntries(params)).filter(([k]) => k !== 'embed'),
    ).toString()}`,
  };
}

/**
 * Drives an external surface's graceful degradation (research R7): the iframe
 * load failure is opaque to the browser, so reachability is judged by the
 * gateway's backend probe. A failed probe renders the placeholder — never a
 * blank frame — and retry re-probes. The base URL resolves at runtime from
 * /config.json (research R8), not at build time.
 */
export const useSurfaceEmbed = (surface: AssistantSurface | undefined): SurfaceEmbedState => {
  const [status, setStatus] = useState<SurfaceProbeStatus>('loading');
  const [embedUrl, setEmbedUrl] = useState<string | null>(null);
  const [standaloneUrl, setStandaloneUrl] = useState<string | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = useCallback(async () => {
    if (!surface) return;
    setStatus('loading');
    setDetail(null);
    try {
      const cfg = await loadSurfacesConfig();
      if (!alive.current) return;
      const entry = cfg.surfaces[surface.baseUrlEnv] ?? {
        baseUrl: defaultSurfaceBaseUrl(),
      };
      const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), PROBE_TIMEOUT_MS));
      const probePath = surface.probe?.path ?? '/api/gateway/surfaces/health';
      // The gateway's surface probe is bearer-gated like every proxy route —
      // headerless calls fail closed with 401.
      const result = await Promise.race([probeSurface(probePath, withAuthHeaders()), timeout]);
      if (!alive.current) return;
      if (result === null) {
        setStatus('unavailable');
        setDetail(`probe timed out after ${PROBE_TIMEOUT_MS}ms`);
        return;
      }
      setDetail(result.detail ?? null);
      if (!result.available) {
        setStatus('unavailable');
        return;
      }
      const deepLinkValue = resolveDeepLinkValue(surface, cfg.connections);
      if (surface.deepLink && !deepLinkValue) {
        // The connection binding is not resolvable: degrade honestly instead
        // of deep-linking an engagement the embed host will silently ignore.
        setStatus('unavailable');
        setDetail(`connection binding "${surface.connection ?? ''}" is not configured`);
        return;
      }
      const urls = buildSurfaceUrls(entry.baseUrl, surface, deepLinkValue);
      setEmbedUrl(urls.embedUrl);
      setStandaloneUrl(urls.standaloneUrl);
      setStatus('available');
    } catch (err) {
      if (!alive.current) return;
      setStatus('unavailable');
      setDetail(err instanceof Error ? err.message : 'probe failed');
    }
  }, [surface]);

  useEffect(() => {
    void run();
  }, [run, attempt]);

  const recheck = useCallback(() => {
    setAttempt((a) => a + 1);
  }, []);

  return { status, embedUrl, standaloneUrl, detail, recheck };
};
