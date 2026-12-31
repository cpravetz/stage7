import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { getAuthTenantId, useAuthStore } from '../stores/authStore';

const BINDING_TYPE = 'haux:backend-auth-binding';
const READY_TYPE = 'haux:backend-auth-ready';
const CHANGED_TYPE = 'haux:backend-auth-changed';
const bindingPattern = /^hauxb_[A-Za-z0-9_-]{1,500}$/;

let cached: { tenant: string; origin: string; binding: string } | undefined;

export function resetHauxBackendAuth(): void {
  cached = undefined;
}

function framed(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function tenantFor(search: string): string | undefined {
  return new URLSearchParams(search).get('hauxTenant')?.trim() || getAuthTenantId() || undefined;
}

/** The Haux origin is configured per tenant; the anonymous framed page can discover it without a token. */
async function fetchOrigin(tenant: string): Promise<string> {
  const response = await fetch(`/api/tool-executor/haux/auth-origin?hauxTenant=${encodeURIComponent(tenant)}`, { cache: 'no-store' });
  if (!response.ok) throw new Error('Haux sign-in status is unavailable; backend sign-in still works.');
  const data = await response.json() as { origin?: unknown };
  if (typeof data.origin !== 'string') throw new Error('Haux sign-in status is unavailable; backend sign-in still works.');
  const origin = new URL(data.origin);
  if (origin.origin !== data.origin || !['http:', 'https:'].includes(origin.protocol)) {
    throw new Error('Haux sign-in status is unavailable; backend sign-in still works.');
  }
  return origin.origin;
}

async function report(action: 'session' | 'logout', binding: string | undefined, tenant: string | undefined, token: string): Promise<boolean> {
  const query = tenant ? `?hauxTenant=${encodeURIComponent(tenant)}` : '';
  const response = await fetch(`/api/tool-executor/haux/user-auth/${action}${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(binding ? { binding } : {}),
  });
  if (response.status === 401) return false;
  if (!response.ok) throw new Error('Could not update Haux sign-in status. Please retry.');
  return true;
}

export function useHauxBackendAuth(mode: 'session' | 'logout') {
  const { search } = useLocation();
  const token = useAuthStore((state) => state.token);
  const [origin, setOrigin] = useState<string>();
  const [binding, setBinding] = useState<string>();
  const [error, setError] = useState<string>();
  const tenant = tenantFor(search);
  const isFramed = framed();
  const attempted = useRef('');

  useEffect(() => {
    if (!isFramed || !tenant) return;
    let active = true;
    setBinding(cached?.tenant === tenant ? cached.binding : undefined);
    setOrigin(undefined);
    fetchOrigin(tenant).then((value) => {
      if (active) setOrigin(value);
    }).catch((err) => {
      if (active) setError(err instanceof Error ? err.message : 'Haux sign-in status is unavailable.');
    });
    return () => { active = false; };
  }, [isFramed, tenant]);

  useEffect(() => {
    if (!isFramed || !tenant || !origin) return;
    const parent = window.parent;
    if (parent === window) return;
    let received = false;
    const listener = (event: MessageEvent<unknown>) => {
      if (event.origin !== origin || event.source !== parent) return;
      if (!event.data || typeof event.data !== 'object') return;
      const data = event.data as { type?: unknown; binding?: unknown };
      if (data.type !== BINDING_TYPE || typeof data.binding !== 'string' || !bindingPattern.test(data.binding)) return;
      received = true;
      cached = { tenant, origin, binding: data.binding };
      setBinding(data.binding);
    };
    window.addEventListener('message', listener);
    const ready = () => { if (!received) parent.postMessage({ type: READY_TYPE }, origin); };
    ready();
    const retries = [500, 1500, 3000].map((delay) => window.setTimeout(ready, delay));
    return () => {
      window.removeEventListener('message', listener);
      retries.forEach((timer) => window.clearTimeout(timer));
    };
  }, [isFramed, tenant, origin]);

  useEffect(() => {
    if (mode !== 'session' || !binding || !origin || !tenant || !token) return;
    const key = `${tenant}:${binding}:${token}`;
    if (attempted.current === key) return;
    attempted.current = key;
    let active = true;
    report('session', binding, tenant, token).then((reported) => {
      if (active && reported) {
        setError(undefined);
        window.parent.postMessage({ type: CHANGED_TYPE }, origin);
      }
    }).catch((err) => {
      if (active) {
        attempted.current = '';
        setError(err instanceof Error ? err.message : 'Could not update Haux sign-in status.');
      }
    });
    return () => { active = false; };
  }, [mode, binding, origin, tenant, token]);

  const logout = async (): Promise<void> => {
    if (!token) return;
    try {
      if (!await report('logout', isFramed ? binding : undefined, isFramed ? tenant : undefined, token)) return;
    } catch (err) {
      if (isFramed) throw err;
      setError(err instanceof Error ? err.message : 'Could not update Haux sign-in status.');
      return;
    }
    if (isFramed && origin) window.parent.postMessage({ type: CHANGED_TYPE }, origin);
  };

  return { error, logout, search };
}
