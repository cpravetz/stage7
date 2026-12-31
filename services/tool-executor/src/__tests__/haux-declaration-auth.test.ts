/**
 * The published Haux declaration carries stage7's backend-owned sign-in and
 * sign-out pages. Haux frames those URLs; it never collects or forwards stage7
 * credentials. The URLs must share one absolute origin (https outside
 * loopback), with no userinfo or fragment, and the declaration must stay
 * consistent when rebuilt for a configured public origin.
 */

import {
  DECLARATION,
  DEFAULT_PUBLIC_ORIGIN,
  buildDeclaration,
  normalizePublicOrigin,
} from '../haux/adapter';

describe('Haux declaration userAuth', () => {
  it('declares a login and a logout page on one origin', () => {
    expect(DECLARATION.userAuth).toBeDefined();
    const { loginUrl, logoutUrl } = DECLARATION.userAuth!;
    expect(logoutUrl).toBeDefined();
    const login = new URL(loginUrl);
    const logout = new URL(logoutUrl!);

    expect(login.origin).toBe(logout.origin);
    expect(login.pathname).toBe('/login');
    expect(logout.pathname).toBe('/logout');
    expect(login.username).toBe('');
    expect(login.password).toBe('');
    expect(login.hash).toBe('');
    expect(logout.hash).toBe('');
    // The dev default is loopback http; a public deployment uses https.
    expect(['http:', 'https:']).toContain(login.protocol);
  });

  it('rebuilds the auth URLs from STAGE7_PUBLIC_ORIGIN', () => {
    const previous = process.env.STAGE7_PUBLIC_ORIGIN;
    process.env.STAGE7_PUBLIC_ORIGIN = 'https://stage7.example';
    try {
      const declaration = buildDeclaration();
      expect(declaration.userAuth).toEqual({
        loginUrl: 'https://stage7.example/login',
        logoutUrl: 'https://stage7.example/logout',
      });
      // The rest of the declaration is unchanged by the origin.
      expect(declaration.agents).toEqual(DECLARATION.agents);
      expect(declaration.connectionCommands).toEqual(['run.start']);
      expect(declaration.coverage).toBe('partial');
      expect(declaration.displayName).toBe('stage7');
    } finally {
      if (previous === undefined) delete process.env.STAGE7_PUBLIC_ORIGIN;
      else process.env.STAGE7_PUBLIC_ORIGIN = previous;
    }
  });

  it('uses the dev origin when no public origin is configured', () => {
    const previous = process.env.STAGE7_PUBLIC_ORIGIN;
    delete process.env.STAGE7_PUBLIC_ORIGIN;
    try {
      expect(buildDeclaration().userAuth!.loginUrl).toBe(`${DEFAULT_PUBLIC_ORIGIN}/login`);
    } finally {
      if (previous === undefined) delete process.env.STAGE7_PUBLIC_ORIGIN;
      else process.env.STAGE7_PUBLIC_ORIGIN = previous;
    }
  });

  it('identifies the tenant on framed URLs without placing credentials in them', () => {
    const declaration = buildDeclaration('https://stage7.example', 'tenant/a');
    const login = new URL(declaration.userAuth!.loginUrl);
    const logout = new URL(declaration.userAuth!.logoutUrl!);
    expect(login.pathname).toBe('/login');
    expect(logout.pathname).toBe('/logout');
    expect(login.searchParams.get('hauxTenant')).toBe('tenant/a');
    expect(logout.searchParams.get('hauxTenant')).toBe('tenant/a');
    expect([...login.searchParams.keys()]).toEqual(['hauxTenant']);
  });

  it('accepts https origins and loopback http, refuses paths and cross-origin pairs', () => {
    expect(normalizePublicOrigin('https://stage7.example/')).toBe('https://stage7.example');
    expect(normalizePublicOrigin('http://localhost:8080')).toBe('http://localhost:8080');
    expect(normalizePublicOrigin('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(() => normalizePublicOrigin('http://stage7.example')).toThrow(/https/);
    expect(() => normalizePublicOrigin('https://stage7.example/api')).toThrow(/bare origin/);
    expect(() => normalizePublicOrigin('https://user:pass@stage7.example')).toThrow(/bare origin/);
    expect(() => normalizePublicOrigin('https://stage7.example/login?x=1')).toThrow(/bare origin/);
  });
});