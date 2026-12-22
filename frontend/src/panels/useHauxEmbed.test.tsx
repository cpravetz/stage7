import '@testing-library/jest-dom';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useHauxEmbed } from './useHauxEmbed';

const HAUX_ORIGIN = 'http://localhost:5173';
const HOST_ORIGIN = 'http://localhost:8080';

const postMessage = (origin: string, data: unknown) => {
  window.dispatchEvent(new MessageEvent('message', { origin, data }));
};

describe('useHauxEmbed', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('builds the iframe src from the configured origin with the EMBED v1 URL contract', () => {
    const { result } = renderHook(() => useHauxEmbed({ origin: HAUX_ORIGIN }));

    expect(result.current.status).toBe('connecting');
    expect(result.current.origin).toBe(HAUX_ORIGIN);
    expect(result.current.iframeSrc).toBe(
      `${HAUX_ORIGIN}/?embed=1&place=watch&hostOrigin=${encodeURIComponent(window.location.origin)}`,
    );
  });

  it('reads VITE_HAUX_ORIGIN when no explicit origin override is given', () => {
    vi.stubEnv('VITE_HAUX_ORIGIN', `${HAUX_ORIGIN}/`);
    const { result } = renderHook(() => useHauxEmbed());

    expect(result.current.status).toBe('connecting');
    expect(result.current.origin).toBe(HAUX_ORIGIN); // trailing slash trimmed
  });

  it('is unconfigured when VITE_HAUX_ORIGIN is unset', () => {
    const { result } = renderHook(() => useHauxEmbed());

    expect(result.current.status).toBe('unconfigured');
    expect(result.current.iframeSrc).toBeNull();
    expect(result.current.origin).toBeNull();
  });

  it('transitions to connected on haux:ready from the configured origin', () => {
    const { result } = renderHook(() => useHauxEmbed({ origin: HAUX_ORIGIN }));

    act(() => postMessage(HAUX_ORIGIN, { version: '1', type: 'haux:ready' }));

    expect(result.current.status).toBe('connected');
  });

  it('ignores inbound messages from any other origin', () => {
    const { result } = renderHook(() => useHauxEmbed({ origin: HAUX_ORIGIN }));

    act(() => postMessage('https://evil.example', { version: '1', type: 'haux:ready' }));
    expect(result.current.status).toBe('connecting');

    act(() => postMessage(HOST_ORIGIN, { version: '1', type: 'haux:ready' }));
    expect(result.current.status).toBe('connecting');
  });

  it('honors haux:resize by capturing a positive height', () => {
    const { result } = renderHook(() => useHauxEmbed({ origin: HAUX_ORIGIN }));

    act(() =>
      postMessage(HAUX_ORIGIN, { version: '1', type: 'haux:resize', height: 812 }),
    );

    expect(result.current.embedHeight).toBe(812);
    // A non-positive or non-numeric height is not applied.
    act(() =>
      postMessage(HAUX_ORIGIN, { version: '1', type: 'haux:resize', height: -1 }),
    );
    expect(result.current.embedHeight).toBe(812);
  });

  it('declares the embed unavailable when haux:ready does not arrive within the watchdog window', () => {
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      useHauxEmbed({ origin: HAUX_ORIGIN, watchdogMs: 15000 }),
    );

    act(() => vi.advanceTimersByTime(14999));
    expect(result.current.status).toBe('connecting');

    act(() => vi.advanceTimersByTime(1));
    expect(result.current.status).toBe('unavailable');
  });

  it('cancels the watchdog once haux:ready arrives', () => {
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      useHauxEmbed({ origin: HAUX_ORIGIN, watchdogMs: 15000 }),
    );

    act(() => postMessage(HAUX_ORIGIN, { version: '1', type: 'haux:ready' }));
    act(() => vi.advanceTimersByTime(60000));

    expect(result.current.status).toBe('connected');
  });

  it('retry returns an unavailable embed to connecting (recovery after Haux restarts)', () => {
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      useHauxEmbed({ origin: HAUX_ORIGIN, watchdogMs: 15000 }),
    );

    act(() => vi.advanceTimersByTime(15000));
    expect(result.current.status).toBe('unavailable');

    act(() => result.current.retry());
    expect(result.current.status).toBe('connecting');

    act(() => postMessage(HAUX_ORIGIN, { version: '1', type: 'haux:ready' }));
    expect(result.current.status).toBe('connected');
  });
});
