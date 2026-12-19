import { Router, Request, Response } from 'express';
import { asyncHandler, httpRequest, logger } from '@stage7/shared';

/**
 * OD-46 Part 3: per-surface reachability probe for declarative external
 * surfaces (the `surfaces` block in an assistant.json). The EntityWorkspace
 * surface panel judges availability through this route because a cross-origin
 * iframe load failure is opaque to the browser (research R7) — the gateway,
 * sitting on mcs_network next to the surface's containers, can actually see it.
 *
 * The probe target is the surface's network-internal address, not the
 * browser-reachable base URL: inside the gateway container the host address of
 * the browser origin would resolve to the gateway itself. The browser origin
 * (consumed by the SPA's /config.json) and the probe target (consumed here)
 * are therefore separate variables per surface.
 *
 * HONEST LIMITATION — liveness, not auth: this probe sends no credentials and
 * judges only whether the target answers. The probe target is the surface's
 * unauthenticated web origin, so a revoked or misconfigured connection is
 * invisible here: the connection's auth health shows up only in the calls
 * that carry the key (the hook ingest, the panel's own embed load), never in
 * this verdict. A revoked connection still probes "reachable".
 *
 * The probe-target map is deployment-level (never per-assistant, per the ADK
 * Folder Rule): each configured surface id reads its target from
 * `HAUX_<SURFACE>_PROBE_URL` / `HAUX_<SURFACE>_PROBE_TIMEOUT_MS` (e.g. the
 * review surface reads HAUX_REVIEW_PROBE_URL). An unknown surface id has no
 * target and answers 404.
 */

export const DEFAULT_PROBE_TIMEOUT_MS = 3000;

/**
 * Deployment-level probe-target map: surface id → env-var stem. Adding a
 * surface to the deployment means adding its env vars; no code change.
 */
const PROBE_TARGET_ENV_STEMS: Record<string, string> = {
  review: 'HAUX_REVIEW',
};

export const probeUrlEnvKey = (surfaceId: string): string => `${PROBE_TARGET_ENV_STEMS[surfaceId] ?? ''}_PROBE_URL`;

export const probeTimeoutEnvKey = (surfaceId: string): string =>
  `${PROBE_TARGET_ENV_STEMS[surfaceId] ?? ''}_PROBE_TIMEOUT_MS`;

export const probeUrl = (surfaceId: string): string | undefined => {
  const stem = PROBE_TARGET_ENV_STEMS[surfaceId];
  if (!stem) return undefined;
  const raw = process.env[`${stem}_PROBE_URL`];
  return raw ? raw.replace(/\/+$/, '') : undefined;
};

export const probeTimeoutMs = (surfaceId: string): number => {
  const stem = PROBE_TARGET_ENV_STEMS[surfaceId];
  if (!stem) return DEFAULT_PROBE_TIMEOUT_MS;
  const parsed = Number(process.env[`${stem}_PROBE_TIMEOUT_MS`]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_PROBE_TIMEOUT_MS;
};

export interface SurfaceProbeOutcome {
  reachable: boolean;
  detail: string | null;
}

/**
 * A plain HTTP GET at the probe target. A 2xx response proves the surface is
 * listening; any non-2xx answer, connection failure, or timeout is the
 * unreachable case. Never throws.
 */
export const probeSurfaceReachability = async (
  url: string,
  timeoutMs: number,
  fetcher: (url: string, options: { method: string; timeoutMs: number }) => Promise<{ ok: boolean; status: number }> = httpRequest,
): Promise<SurfaceProbeOutcome> => {
  try {
    const response = await fetcher(url, { method: 'GET', timeoutMs });
    if (response.ok) {
      return { reachable: true, detail: null };
    }
    return { reachable: false, detail: `probe target responded ${response.status}` };
  } catch (err) {
    return { reachable: false, detail: err instanceof Error ? err.message : 'probe failed' };
  }
};

const router: Router = Router();

router.get('/:surfaceId/health', asyncHandler(async (req: Request, res: Response) => {
  const surfaceId = req.params.surfaceId;
  const url = probeUrl(surfaceId);
  if (!url) {
    return res.status(404).json({
      error: `No probe target configured for surface: ${surfaceId}`,
    });
  }
  const timeoutMs = probeTimeoutMs(surfaceId);
  const outcome = await probeSurfaceReachability(url, timeoutMs);
  logger.info({ surfaceId, url, reachable: outcome.reachable, detail: outcome.detail }, 'Surface reachability probe');
  return res.json({
    surface: {
      id: surfaceId,
      status: outcome.reachable ? 'reachable' : 'unreachable',
      target: url,
      detail: outcome.detail,
      checkedAt: new Date().toISOString(),
    },
  });
}));

export default router;
