/**
 * Haux origin resolution tests (OD-54 D2).
 *
 * Pins the pure origin resolution (unchanged contract) and the runtime-origin
 * hook: tenant config first, the build-time env define second — the env
 * define is kept as fallback for deployments that never configure a tenant
 * connection.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { resolveHauxOrigin, resetRuntimeHauxOriginCache, useHauxOrigin } from './hauxOrigin';

const searchMock = vi.fn();

beforeEach(() => {
  searchMock.mockReset();
  resetRuntimeHauxOriginCache();
  // stub global fetch for the runtime read
  vi.stubGlobal('fetch', searchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveHauxOrigin: the pure rule (unchanged)', () => {
  it('normalizes and builds the watch URL', () => {
    expect(resolveHauxOrigin('https://haux.example/')).toEqual({
      origin: 'https://haux.example',
      watchUrl: 'https://haux.example/?place=watch',
    });
  });

  it('an empty value is unconfigured', () => {
    expect(resolveHauxOrigin(undefined)).toEqual({ origin: null, watchUrl: null });
    expect(resolveHauxOrigin('   ')).toEqual({ origin: null, watchUrl: null });
  });
});

describe('useHauxOrigin: tenant config first, env define second', () => {
  it('resolves the tenant runtime origin when configured', async () => {
    searchMock.mockResolvedValue(new Response(
      JSON.stringify({ configured: true, connectionId: 'conn_x', hauxOrigin: 'https://tenant.haux.example' }),
      { status: 200 },
    ));

    const { result } = renderHook(() => useHauxOrigin());

    await waitFor(() => expect(result.current).toBe('https://tenant.haux.example'));
  });

  it('falls back to the env define when the tenant has no connection', async () => {
    searchMock.mockResolvedValue(new Response(JSON.stringify({ configured: false }), { status: 200 }));

    const { result } = renderHook(() => useHauxOrigin());

    await waitFor(() => {
      // The build-time define's dev default (vite.config injects it in tests
      // too) answers when the tenant has no config.
      expect(result.current).toBe('http://localhost:5173');
    });
  });

  it('falls back to the env define when the status read is unauthorized', async () => {
    searchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }));

    const { result } = renderHook(() => useHauxOrigin());

    await waitFor(() => expect(result.current).toBe('http://localhost:5173'));
  });

  it('a failed runtime read falls back to the env define without throwing', async () => {
    searchMock.mockRejectedValue(new Error('network down'));

    const { result } = renderHook(() => useHauxOrigin());

    await waitFor(() => expect(result.current).toBe('http://localhost:5173'));
  });

  it('the runtime read targets the tenant-scoped status route with auth headers', async () => {
    localStorage.setItem('token', 'test-token'); // withAuthHeaders reads it
    searchMock.mockResolvedValue(new Response(JSON.stringify({ configured: false }), { status: 200 }));

    renderHook(() => useHauxOrigin());
    await waitFor(() => expect(searchMock).toHaveBeenCalled());

    const [path, init] = searchMock.mock.calls[0] as [string, RequestInit];
    // The status route, not POST /documents/search: the search contract can
    // never match the settings doc (filter keys map to data.*, and the
    // ownerless doc fails the search's userId filter). The status route
    // resolves the tenant server-side from the verified auth headers.
    expect(path).toBe('/api/tool-executor/haux/connection');
    expect((init as { method?: string }).method).toBeUndefined(); // GET
    expect((init as { headers?: Record<string, string> }).headers?.Authorization).toBe('Bearer test-token');
  });
});
