/**
 * Haux origin resolution tests (OD-54 D2; env fallback removed, OD-55 D6).
 *
 * Pins the pure origin resolution (unchanged contract) and the runtime-origin
 * hook: the tenant's saved connection is the only source — unconfigured is
 * the disabled state (undefined). There is no build-time env fallback.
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

describe('useHauxOrigin: the tenant config is the only source', () => {
  it('resolves the tenant runtime origin when configured', async () => {
    searchMock.mockResolvedValue(new Response(
      JSON.stringify({ configured: true, connectionId: 'conn_x', hauxOrigin: 'https://tenant.haux.example' }),
      { status: 200 },
    ));

    const { result } = renderHook(() => useHauxOrigin());

    await waitFor(() => expect(result.current).toBe('https://tenant.haux.example'));
  });

  it('is undefined (disabled) when the tenant has no connection', async () => {
    searchMock.mockResolvedValue(new Response(JSON.stringify({ configured: false }), { status: 200 }));

    const { result } = renderHook(() => useHauxOrigin());

    await waitFor(() => {
      // No env fallback exists: an unconfigured tenant stays unconfigured.
      expect(result.current).toBeUndefined();
    });
  });

  it('is undefined (disabled) when the status read is unauthorized', async () => {
    searchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }));

    const { result } = renderHook(() => useHauxOrigin());

    await waitFor(() => expect(result.current).toBeUndefined());
  });

  it('a failed runtime read stays undefined (disabled) without throwing', async () => {
    searchMock.mockRejectedValue(new Error('network down'));

    const { result } = renderHook(() => useHauxOrigin());

    await waitFor(() => expect(result.current).toBeUndefined());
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
