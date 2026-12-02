import { create } from 'zustand';
import axios from 'axios';
import api from '../services/api';

/**
 * Client-side mirror of the auth service's user-token lifetime (7 days, see
 * USER_TOKEN_TTL_SECONDS in services/auth/src/services/TokenService.ts).
 *
 * The refresh-ahead window must stay FAR below the token TTL: the request
 * interceptor refreshes whenever a token is inside this window, so a window
 * equal to (or longer than) the TTL makes every request trigger a refresh.
 * That flood trips the auth service's per-IP tokenLimiter (200 refreshes /
 * 15 min, aggregated across all browser traffic behind the gateway), and
 * once real tokens expire the 429'd refreshes can no longer recover the
 * session — every API call then fails 401. One hour refreshes at most once
 * per client per hour while still renewing well ahead of expiry.
 */
const REFRESH_AHEAD_WINDOW_SECONDS = 60 * 60;

interface AuthUser {
  id: string;
  email: string;
  name: string;
  roles: string[];
  /** Login responses carry the user's tenant; the Vault scopes secrets by it. */
  tenantId?: string;
}

interface AuthState {
  token: string | null;
  user: AuthUser | null;
  login: (email: string, password: string) => Promise<void>;
  register: (name: string, email: string, password: string) => Promise<void>;
  logout: () => void;
  setToken: (token: string) => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  token: localStorage.getItem('token'),
  user: null,
  login: async (email: string, password: string) => {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) throw new Error('Login failed');
    const data = await res.json();
    localStorage.setItem('token', data.token);
    set({ token: data.token, user: data.user });
  },
  register: async (name, email, password) => {
    try {
      const res = await api.post('/auth/register', { name, email, password });
      localStorage.setItem('token', res.data.token);
      set({ token: res.data.token, user: res.data.user });
    } catch (err) {
      if (axios.isAxiosError(err)) {
        if (err.response?.status === 409) {
          throw new Error('An account with this email already exists');
        }
        const message = (err.response?.data as { error?: string } | undefined)?.error;
        throw new Error(message || 'Registration failed');
      }
      throw err;
    }
  },
  logout: () => {
    localStorage.removeItem('token');
    set({ token: null, user: null });
  },
  setToken: (token: string) => {
    localStorage.setItem('token', token);
    set({ token });
  },
}));

export function authTokenExpiringSoon(token: string, withinSeconds = REFRESH_AHEAD_WINDOW_SECONDS): boolean {
  try {
    const payload = token.split('.')[1];
    if (!payload) return false;
    const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    const exp = typeof claims.exp === 'number' ? claims.exp : Number(claims.exp);
    return Number.isFinite(exp) && exp - Math.floor(Date.now() / 1000) <= withinSeconds;
  } catch {
    return false;
  }
}

/**
 * The tenant the authenticated user's token belongs to. Prefers the login
 * response's `user.tenantId`; after a page refresh only the token survives in
 * localStorage, so fall back to the token's own claims — the same tenant the
 * gateway and Vault verify. Returns null when there is no session.
 */
export function getAuthTenantId(): string | null {
  const { token, user } = useAuthStore.getState();
  if (user?.tenantId) return user.tenantId;
  if (!token) return null;
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof claims.tenantId === 'string' && claims.tenantId ? claims.tenantId : null;
  } catch {
    return null;
  }
}
