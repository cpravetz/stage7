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
      JSON.stringify({ documents: [{ data: { hauxOrigin: 'https://tenant.haux.example' } }] }),
      { status: 200 },
    ));

    const { result } = renderHook(() => useHauxOrigin());

    await waitFor(() => expect(result.current).toBe('https://tenant.haux.example'));
  });

  it('falls back to the env define when the tenant has no config', async () => {
    searchMock.mockResolvedValue(new Response(JSON.stringify({ documents: [] }), { status: 200 }));

    const { result } = renderHook(() => useHauxOrigin());

    await waitFor(() => {
      // The build-time define's dev default (vite.config injects it in tests
      // too) answers when the tenant has no config.
      expect(result.current).toBe('http://localhost:5173');
    });
  });

  it('a failed runtime read falls back to the env define without throwing', async () => {
    searchMock.mockRejectedValue(new Error('network down'));

    const { result } = renderHook(() => useHauxOrigin());

    await waitFor(() => expect(result.current).toBe('http://localhost:5173'));
  });

  it('the runtime read is scoped to the settings collection and doc id', async () => {
    searchMock.mockResolvedValue(new Response(JSON.stringify({ documents: [] }), { status: 200 }));

    renderHook(() => useHauxOrigin());
    await waitFor(() => expect(searchMock).toHaveBeenCalled());

    const [path, init] = searchMock.mock.calls[0];
    expect(path).toBe('/api/artifacts/documents/search');
    const body = JSON.parse((init as { body: string }).body);
    expect(body.collection).toBe('settings');
    expect(body.filter).toEqual({ id: 'haux/connection' });
  });
});
