import { describe, it, expect, afterEach, vi } from 'vitest';
import { authTokenExpiringSoon } from './authStore';

/**
 * Regression guard for the auth refresh storm: authTokenExpiringSoon's
 * default window was briefly set to the full 7-day token TTL, which made
 * every token "expiring soon" from issuance. The request interceptor then
 * called POST /api/auth/refresh on every API request, tripping the auth
 * service's per-IP tokenLimiter (429) and cascading 401s once real tokens
 * expired. A freshly issued token must never be considered expiring soon.
 */

const b64url = (obj: unknown): string =>
  btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const tokenWithExp = (expSecondsFromNow: number): string =>
  `header.${b64url({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })}.sig`;

afterEach(() => {
  vi.useRealTimers();
});

describe('authTokenExpiringSoon', () => {
  it('does not consider a freshly issued token expiring soon (refresh-storm regression)', () => {
    // A token with the full 7-day user-token lifetime remaining.
    const fresh = tokenWithExp(7 * 24 * 60 * 60);
    expect(authTokenExpiringSoon(fresh)).toBe(false);
  });

  it('does not consider a token with hours of lifetime remaining expiring soon', () => {
    const recent = tokenWithExp(6 * 60 * 60);
    expect(authTokenExpiringSoon(recent)).toBe(false);
  });

  it('considers a token inside the refresh-ahead window expiring soon', () => {
    const soon = tokenWithExp(30 * 60); // 30 minutes left
    expect(authTokenExpiringSoon(soon)).toBe(true);
  });

  it('considers an expired token expiring soon', () => {
    const expired = tokenWithExp(-60);
    expect(authTokenExpiringSoon(expired)).toBe(true);
  });

  it('returns false for malformed tokens', () => {
    expect(authTokenExpiringSoon('not-a-jwt')).toBe(false);
    expect(authTokenExpiringSoon('header.sig')).toBe(false);
  });

  it('honors an explicit window override', () => {
    const token = tokenWithExp(2 * 60 * 60); // 2 hours left
    expect(authTokenExpiringSoon(token, 60 * 60)).toBe(false);
    expect(authTokenExpiringSoon(token, 3 * 60 * 60)).toBe(true);
  });
});
