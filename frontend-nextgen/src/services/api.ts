import axios from 'axios';
import { useAuthStore } from '../stores/authStore';
import { authTokenExpiringSoon } from '../stores/authStore';

const api = axios.create({
  baseURL: '/api',
  headers: {
    'Content-Type': 'application/json',
  },
});

api.interceptors.request.use(
  async (config) => {
    let token = useAuthStore.getState().token || localStorage.getItem('token');
    if (token && authTokenExpiringSoon(token)) {
      try {
        const refresh = await axios.post('/api/auth/refresh', { token });
        if (typeof refresh.data?.token === 'string') {
          token = refresh.data.token;
          useAuthStore.getState().setToken(token);
        }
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
      && /^\/api\/auth\/(?:login|register|refresh|verify)(?:[/?]|$)/.test(original.url);
    if (!authEndpoint && error.response?.status === 401 && !original._retry && (useAuthStore.getState().token || localStorage.getItem('token'))) {
      original._retry = true;
      const token = useAuthStore.getState().token || localStorage.getItem('token');
      try {
        const res = await axios.post('/api/auth/refresh', { token });
        const newToken = res.data?.token;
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
