import axios from 'axios';
import { useAuthStore } from '../stores/authStore';
import { authTokenExpiringSoon } from '../stores/authStore';

const api = axios.create({
  baseURL: '/api',
  headers: {
    'Content-Type': 'application/json',
  },
});

let refreshPromise: Promise<string | null> | null = null;

const refreshTokenOnce = (): Promise<string | null> => {
  if (refreshPromise) return refreshPromise;
  const token = useAuthStore.getState().token || localStorage.getItem('token');
  if (!token) return Promise.resolve(null);

  refreshPromise = axios.post('/api/auth/refresh', { token })
    .then((refresh) => {
      const newToken = refresh.data?.token;
      if (typeof newToken !== 'string') return null;
      useAuthStore.getState().setToken(newToken);
      return newToken;
    })
    .catch((error) => {
      // A 401 is the only outcome that means the session is truly gone; it is
      // rethrown so the callers below perform the single logout+redirect. A 429
      // (refresh rate limit), 5xx or network failure means the refresh was never
      // judged, so the existing token is kept and the request proceeds with it.
      const status = (axios.isAxiosError(error) ? error.response?.status : undefined)
        ?? (error as { response?: { status?: number } })?.response?.status;
      if (status === 401) throw error;
      return null;
    })
    .finally(() => {
      refreshPromise = null;
    });
  return refreshPromise;
};

api.interceptors.request.use(
  async (config) => {
    let token = useAuthStore.getState().token || localStorage.getItem('token');
    if (token && authTokenExpiringSoon(token)) {
      try {
        const refreshedToken = await refreshTokenOnce();
        if (refreshedToken) token = refreshedToken;
      } catch (refreshError) {
        const status = (axios.isAxiosError(refreshError) ? refreshError.response?.status : undefined)
          ?? (refreshError as { response?: { status?: number } })?.response?.status;
        if (status === 401) {
          useAuthStore.getState().logout();
          window.location.href = '/login';
          throw refreshError;
        }
        // A refresh transport or 5xx failure must not destroy a valid session.
      }
    }
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => Promise.reject(error)
);

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const original = error.config;
    // The one client-side refresh path (the main.tsx fetch wrapper was
    // removed). Only a session-expiry 401 — a request made with a stored
    // token — enters the recovery cycle; a 401 from the login or register
    // call itself must surface on the form, not redirect the page.
    const authEndpoint = typeof original?.url === 'string'
      && /^\/(?:api\/)?auth\/(?:login|register|refresh|verify)(?:[/?]|$)/.test(original.url);
    if (!authEndpoint && error.response?.status === 401 && !original._retry && (useAuthStore.getState().token || localStorage.getItem('token'))) {
      original._retry = true;
      try {
        const newToken = await refreshTokenOnce();
        if (newToken) {
          useAuthStore.getState().setToken(newToken);
          original.headers.Authorization = `Bearer ${newToken}`;
          return api(original);
        }
        console.error('[api] Token refresh succeeded but returned no token');
      } catch (refreshError) {
        console.error('[api] Token refresh failed', refreshError);
        const status = (axios.isAxiosError(refreshError) ? refreshError.response?.status : undefined)
          ?? (refreshError as { response?: { status?: number } })?.response?.status;
        if (status === 401) {
          useAuthStore.getState().logout();
          window.location.href = '/login';
        }
        return Promise.reject(error);
      }
    }
    return Promise.reject(error);
  }
);

export default api;
