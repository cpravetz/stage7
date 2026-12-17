import { Router, Request, Response } from 'express';
import { asyncHandler, httpRequest, logger } from '@stage7/shared';

/**
 * OD-39 D1: backend reachability probe for the AUX stack. The EntityWorkspace
 * AUX tab judges AUX availability through this route because a cross-origin
 * iframe load failure is opaque to the browser (research R7) — the gateway,
 * sitting on mcs_network next to the AUX containers, can actually see it.
 *
 * The probe target is the AUX web surface on the shared network, not the
 * browser-reachable AUX_BASE_URL: inside the gateway container the host
 * address of AUX_BASE_URL would resolve to the gateway itself. AUX_BASE_URL
 * (browser origin, consumed by the SPA's /config.json) and AUX_PROBE_URL
 * (mcs_network address, consumed here) are therefore separate variables.
 */

export const DEFAULT_AUX_PROBE_URL = 'http://aux-web:8787';
export const DEFAULT_AUX_PROBE_TIMEOUT_MS = 3000;

export const auxProbeUrl = (): string =>
  (process.env.AUX_PROBE_URL || DEFAULT_AUX_PROBE_URL).replace(/\/+$/, '');

export const auxProbeTimeoutMs = (): number => {
  const parsed = Number(process.env.AUX_PROBE_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AUX_PROBE_TIMEOUT_MS;
};

export interface AuxProbeOutcome {
  reachable: boolean;
  detail: string | null;
}

/**
 * A plain HTTP GET at the probe target. Any HTTP response at all proves
 * something is listening; connection and timeout failures are the
 * unreachable cases. Never throws.
 */
export const probeAuxReachability = async (
  url: string,
  timeoutMs: number,
  fetcher: (url: string, options: { method: string; timeoutMs: number }) => Promise<{ ok: boolean; status: number }> = httpRequest,
): Promise<AuxProbeOutcome> => {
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

router.get('/health', asyncHandler(async (_req: Request, res: Response) => {
  const url = auxProbeUrl();
  const timeoutMs = auxProbeTimeoutMs();
  const outcome = await probeAuxReachability(url, timeoutMs);
  logger.info({ url, reachable: outcome.reachable, detail: outcome.detail }, 'AUX reachability probe');
  res.json({
    aux: {
      status: outcome.reachable ? 'reachable' : 'unreachable',
      target: url,
      detail: outcome.detail,
      checkedAt: new Date().toISOString(),
    },
  });
}));

export default router;
