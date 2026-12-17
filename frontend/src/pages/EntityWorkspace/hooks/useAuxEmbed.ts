import { useCallback, useEffect, useRef, useState } from 'react';
import { loadAuxConfig, probeAux } from '../../../utils/auxConfig';

export type AuxProbeStatus = 'loading' | 'available' | 'unavailable';

export interface AuxEmbedState {
  status: AuxProbeStatus;
  auxBaseUrl: string | null;
  detail: string | null;
  recheck: () => void;
}

const PROBE_TIMEOUT_MS = 5000;

/**
 * Drives the AUX tab's graceful degradation (research R7): the iframe load
 * failure is opaque to the browser, so AUX reachability is judged by the
 * gateway's backend probe. A failed probe renders the placeholder — never a
 * blank frame — and retry re-probes. AUX_BASE_URL resolves at runtime from
 * /config.json (research R8), not at build time.
 */
export const useAuxEmbed = (): AuxEmbedState => {
  const [status, setStatus] = useState<AuxProbeStatus>('loading');
  const [auxBaseUrl, setAuxBaseUrl] = useState<string | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = useCallback(async (currentAttempt: number) => {
    setStatus('loading');
    setDetail(null);
    try {
      const cfg = await loadAuxConfig();
      if (!alive.current) return;
      setAuxBaseUrl(cfg.auxBaseUrl);
      const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), PROBE_TIMEOUT_MS));
      const result = await Promise.race([probeAux(), timeout]);
      if (!alive.current) return;
      if (result === null) {
        setStatus('unavailable');
        setDetail(`probe timed out after ${PROBE_TIMEOUT_MS}ms`);
        return;
      }
      setDetail(result.detail ?? null);
      setStatus(result.available ? 'available' : 'unavailable');
    } catch (err) {
      if (!alive.current) return;
      setStatus('unavailable');
      setDetail(err instanceof Error ? err.message : 'probe failed');
    }
  }, []);

  useEffect(() => {
    void run(attempt);
  }, [run, attempt]);

  const recheck = useCallback(() => {
    setAttempt((a) => a + 1);
  }, []);

  return { status, auxBaseUrl, detail, recheck };
};
