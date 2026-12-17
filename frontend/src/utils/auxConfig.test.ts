import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAuxBaseUrlDefault, loadAuxConfig, probeAux, resetAuxConfigCache } from './auxConfig';

describe('auxConfig runtime loading', () => {
  beforeEach(() => {
    resetAuxConfigCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetAuxConfigCache();
  });

  it('falls back to the default AUX URL when /config.json is absent (404)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
    const cfg = await loadAuxConfig();
    expect(cfg.auxBaseUrl).toBe(getAuxBaseUrlDefault());
  });

  it('falls back to the default when /config.json cannot be fetched at all', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('network down');
    }));
    const cfg = await loadAuxConfig();
    expect(cfg.auxBaseUrl).toBe(getAuxBaseUrlDefault());
  });

  it('resolves auxBaseUrl from /config.json at runtime — not build time', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('/config.json');
      return { ok: true, status: 200, json: async () => ({ auxBaseUrl: 'http://aux.example.internal:5173' }) };
    }));
    const cfg = await loadAuxConfig();
    expect(cfg.auxBaseUrl).toBe('http://aux.example.internal:5173');
  });

  it('uses the default when config.json has a malformed auxBaseUrl', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ auxBaseUrl: 42 }) })));
    const cfg = await loadAuxConfig();
    expect(cfg.auxBaseUrl).toBe(getAuxBaseUrlDefault());
  });

  it('caches after first successful load', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => ({ auxBaseUrl: 'http://aux.cached:5173' }) };
    }));
    await loadAuxConfig();
    await loadAuxConfig();
    expect(calls).toBe(1);
  });
});

describe('probeAux', () => {
  it('reports available when the gateway probe says AUX is reachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ aux: { status: 'reachable' } }) })));
    expect(await probeAux()).toEqual({ available: true, detail: 'reachable' });
  });

  it('reports unavailable when AUX is unreachable from the gateway', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ aux: { status: 'unreachable' } }) })));
    const result = await probeAux();
    expect(result.available).toBe(false);
  });

  it('reports unavailable when the probe route itself fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502 })));
    const result = await probeAux();
    expect(result.available).toBe(false);
  });

  it('reports unavailable on network error, never throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('econnrefused');
    }));
    const result = await probeAux();
    expect(result.available).toBe(false);
  });
});
