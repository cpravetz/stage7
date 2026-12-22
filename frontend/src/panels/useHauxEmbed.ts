import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * Client for Haux's EMBED protocol v1 (cpravetz/haux packages/protocol/src/embed.ts,
 * reference only — deliberately no @haux dependency). The hook mounts an iframe at
 * `<origin>/?embed=1&place=watch&hostOrigin=<stage7 origin>`, validates every inbound
 * `message` event's origin against the configured Haux origin, and honors
 * `haux:ready` / `haux:resize`.
 *
 * States are explicit and never silent or blank: unconfigured (no VITE_HAUX_ORIGIN),
 * unavailable (ready watchdog timed out — link-out affordance), connected.
 */
export type HauxEmbedStatus = 'unconfigured' | 'connecting' | 'connected' | 'unavailable';

export interface HauxEmbedMessage {
  version?: string;
  type?: string;
  [key: string]: unknown;
}

export interface UseHauxEmbedOptions {
  /** ms to wait for `haux:ready` before declaring the embed unavailable (default 15000) */
  watchdogMs?: number;
  /** The Haux origin to embed; defaults to the VITE_HAUX_ORIGIN env var */
  origin?: string;
  /** Where postMessage events come from; overridable for tests */
  targetWindow?: () => Window | null;
}

export interface HauxEmbed {
  status: HauxEmbedStatus;
  /** The configured Haux origin (trailing slash trimmed), or null when unconfigured */
  origin: string | null;
  /** Full iframe src, or null when unconfigured */
  iframeSrc: string | null;
  /** Height (px) applied from `haux:resize`; undefined → use the CSS default */
  embedHeight: number | undefined;
  /** Reload the iframe and restart the watchdog (also used for recovery after unavailable) */
  retry: () => void;
  /** Ref to attach to the iframe element */
  iframeRef: React.RefObject<HTMLIFrameElement>;
}

const isRecord = (value: unknown): value is HauxEmbedMessage =>
  typeof value === 'object' && value !== null;

const normalizeOrigin = (raw: string): string => raw.trim().replace(/\/+$/, '');

const sameOrigin = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

export function useHauxEmbed(options: UseHauxEmbedOptions = {}): HauxEmbed {
  const envOrigin = import.meta.env.VITE_HAUX_ORIGIN as string | undefined;
  const rawOrigin = options.origin ?? envOrigin;
  const origin = rawOrigin ? normalizeOrigin(rawOrigin) : null;
  const watchdogMs = options.watchdogMs ?? 15000;
  const getWindow = options.targetWindow ?? (() => window);

  const [status, setStatus] = useState<HauxEmbedStatus>(origin ? 'connecting' : 'unconfigured');
  const [mountNonce, setMountNonce] = useState(0);
  const [embedHeight, setEmbedHeight] = useState<number | undefined>(undefined);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const iframeSrc = useMemo(() => {
    if (!origin) return null;
    const hostOrigin = typeof window !== 'undefined' ? window.location.origin : '';
    return `${origin}/?embed=1&place=watch&hostOrigin=${encodeURIComponent(hostOrigin)}`;
    // mountNonce in deps reloads the iframe after a retry
  }, [origin, mountNonce]);

  const retry = useCallback(() => {
    if (!origin) return;
    setEmbedHeight(undefined);
    setStatus('connecting');
    setMountNonce((n) => n + 1);
  }, [origin]);

  // The watchdog only makes sense while the embed can still go ready.
  useEffect(() => {
    if (!origin || status !== 'connecting') return;
    const timer = window.setTimeout(() => setStatus('unavailable'), watchdogMs);
    return () => window.clearTimeout(timer);
  }, [origin, status, watchdogMs, mountNonce]);

  // Validate every inbound message's origin against the configured origin;
  // anything else (including other embedded apps on the page) is ignored.
  useEffect(() => {
    if (!origin) return;
    const parent = getWindow();
    if (!parent) return;
    const onMessage = (event: MessageEvent) => {
      if (!sameOrigin(String(event.origin), origin)) return;
      if (!isRecord(event.data)) return;
      if (event.data.type === 'haux:ready') {
        setStatus('connected');
      } else if (event.data.type === 'haux:resize') {
        const height = event.data.height;
        if (typeof height === 'number' && height > 0) setEmbedHeight(height);
      }
    };
    parent.addEventListener('message', onMessage);
    return () => parent.removeEventListener('message', onMessage);
  }, [origin, getWindow, mountNonce]);

  return { status, origin, iframeSrc, embedHeight, retry, iframeRef };
}
