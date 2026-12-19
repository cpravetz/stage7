import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultSurfaceBaseUrl,
  loadSurfacesConfig,
  probeSurface,
  resetSurfacesConfigCache,
} from './surfacesConfig';

describe('surfacesConfig runtime loading', () => {
  beforeEach(() => {
    resetSurfacesConfigCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetSurfacesConfigCache();
  });

  it('falls back to empty maps when /config.json is absent (404)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
    const cfg = await loadSurfacesConfig();
    expect(cfg.surfaces).toEqual({});
    expect(cfg.connections).toEqual({});
  });

  it('falls back to empty maps when /config.json cannot be fetched at all', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('network down');
    }));
    const cfg = await loadSurfacesConfig();
    expect(cfg.surfaces).toEqual({});
    expect(cfg.connections).toEqual({});
  });

  it('resolves surface base URLs and connection bindings from /config.json at runtime — not build time', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('/config.json');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          surfaces: { review: { baseUrl: 'http://surface.example.internal:5173' } },
          connections: { haux: { connectionId: 'conn_01H8XXXXXXXXXXXXXXXXXX' } },
        }),
      };
    }));
    const cfg = await loadSurfacesConfig();
    expect(cfg.surfaces.review.baseUrl).toBe('http://surface.example.internal:5173');
    expect(cfg.connections.haux.connectionId).toBe('conn_01H8XXXXXXXXXXXXXXXXXX');
  });

  it('ignores malformed surface and connection entries instead of crashing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        surfaces: { review: { baseUrl: 42 }, broken: 'nope' },
        connections: { haux: { connectionId: null } },
      }),
    })));
    const cfg = await loadSurfacesConfig();
    expect(cfg.surfaces).toEqual({});
    expect(cfg.connections).toEqual({});
  });

  it('caches after first successful load', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          surfaces: { review: { baseUrl: 'http://surface.cached:5173' } },
          connections: {},
        }),
      };
    }));
    await loadSurfacesConfig();
    await loadSurfacesConfig();
    expect(calls).toBe(1);
  });

  it('exposes the default base URL for an unconfigured surface', () => {
    expect(defaultSurfaceBaseUrl()).toBe('http://localhost:5173');
  });
});

describe('probeSurface', () => {
  it('reports available when the gateway probe says the surface is reachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ surface: { status: 'reachable', detail: null } }),
    })));
    expect(await probeSurface('/api/gateway/surfaces/review/health')).toEqual({ available: true, detail: 'reachable' });
  });

  it('reports unavailable when the surface is unreachable from the gateway', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ surface: { status: 'unreachable', detail: 'probe target responded 502' } }),
    })));
    const result = await probeSurface('/api/gateway/surfaces/review/health');
    expect(result.available).toBe(false);
    expect(result.detail).toContain('502');
  });

  it('reports unavailable when the probe route itself fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502 })));
    const result = await probeSurface('/api/gateway/surfaces/review/health');
    expect(result.available).toBe(false);
  });

  it('reports unavailable on network error, never throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('econnrefused');
    }));
    const result = await probeSurface('/api/gateway/surfaces/review/health');
    expect(result.available).toBe(false);
  });
});
