import { act, renderHook, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { resetHauxBackendAuth, useHauxBackendAuth } from './hauxBackendAuth';
import { useAuthStore } from '../stores/authStore';

const origin = 'https://haux.example';
const parent = { postMessage: vi.fn() };
const originalParent = Object.getOwnPropertyDescriptor(window, 'parent');
const originalTop = Object.getOwnPropertyDescriptor(window, 'top');
const fetchMock = vi.fn();

function wrapper({ children }: { children: ReactNode }) {
  return <MemoryRouter initialEntries={['/login?hauxTenant=tenant-test']}>{children}</MemoryRouter>;
}

function message(source: unknown, eventOrigin = origin, data: unknown = { type: 'haux:backend-auth-binding', binding: 'hauxb_test' }) {
  window.dispatchEvent(new MessageEvent('message', { origin: eventOrigin, source: source as Window, data }));
}

beforeEach(() => {
  resetHauxBackendAuth();
  localStorage.clear();
  useAuthStore.setState({ token: null, user: null });
  parent.postMessage.mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation((url: string) => {
    if (url.includes('auth-origin')) return Promise.resolve(new Response(JSON.stringify({ origin }), { status: 200 }));
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  });
  vi.stubGlobal('fetch', fetchMock);
  Object.defineProperty(window, 'top', { value: {}, configurable: true });
  Object.defineProperty(window, 'parent', { value: parent, configurable: true });
});

afterEach(() => {
  if (originalParent) Object.defineProperty(window, 'parent', originalParent);
  if (originalTop) Object.defineProperty(window, 'top', originalTop);
  vi.unstubAllGlobals();
});

describe('Haux backend authentication handshake', () => {
  it('sends ready only to the configured origin and rejects untrusted sources and malformed bindings', async () => {
    renderHook(() => useHauxBackendAuth('session'), { wrapper });
    await waitFor(() => expect(parent.postMessage).toHaveBeenCalledWith({ type: 'haux:backend-auth-ready' }, origin));
    act(() => {
      message({}, origin);
      message(parent, 'https://evil.example');
      message(parent, origin, { type: 'haux:backend-auth-binding', binding: 'invalid' });
      message(parent, origin, { type: 'haux:backend-auth-changed', state: 'signed-in' });
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not report an opening frame; reports only after a verified stage7 login', async () => {
    renderHook(() => useHauxBackendAuth('session'), { wrapper });
    await waitFor(() => expect(parent.postMessage).toHaveBeenCalled());
    act(() => message(parent));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    act(() => useAuthStore.setState({ token: 'stage7-token' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const [path, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(path).toContain('/user-auth/session?hauxTenant=tenant-test');
    expect(init.body).toBe(JSON.stringify({ binding: 'hauxb_test' }));
    expect(init.headers).toMatchObject({ Authorization: 'Bearer stage7-token' });
    await waitFor(() => expect(parent.postMessage).toHaveBeenCalledWith({ type: 'haux:backend-auth-changed' }, origin));
  });

  it('reports explicit logout without sending a browser-provided state', async () => {
    useAuthStore.setState({ token: 'stage7-token' });
    const { result } = renderHook(() => useHauxBackendAuth('logout'), { wrapper });
    await waitFor(() => expect(parent.postMessage).toHaveBeenCalled());
    act(() => message(parent));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => result.current.logout());
    const [path, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(path).toContain('/user-auth/logout');
    expect(init.body).toBe(JSON.stringify({ binding: 'hauxb_test' }));
  });

  it('surfaces a failed logout and does not notify Haux of a change', async () => {
    useAuthStore.setState({ token: 'stage7-token' });
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('auth-origin')) return Promise.resolve(new Response(JSON.stringify({ origin }), { status: 200 }));
      return Promise.resolve(new Response(JSON.stringify({ error: 'unavailable' }), { status: 502 }));
    });
    const { result } = renderHook(() => useHauxBackendAuth('logout'), { wrapper });
    await waitFor(() => expect(parent.postMessage).toHaveBeenCalled());
    act(() => message(parent));
    await act(async () => {
      await expect(result.current.logout()).rejects.toThrow('Could not update Haux sign-in status');
    });
    expect(parent.postMessage).not.toHaveBeenCalledWith({ type: 'haux:backend-auth-changed' }, origin);
  });
});
