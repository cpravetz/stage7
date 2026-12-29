/**
 * Per-tenant Haux connection resolution suite (OD-54 D2; env fallback removed, OD-55 D6).
 *
 * Pins the resolution contract the push seam relies on: the tenant's stored
 * config (settings document + vault secret) is the ONLY source; unconfigured
 * is the disabled no-op (null). Environment variables are never consulted —
 * setting them changes nothing. Plus the warn-and-skip degradation when the
 * config or secret source fails. The artifacts and vault transports are
 * recording fakes; no server runs.
 */

const httpRequestMock = jest.fn();

jest.mock('@stage7/shared', () => {
  const actual = jest.requireActual('@stage7/shared');
  return { ...actual, httpRequest: (...args: unknown[]) => httpRequestMock(...args) };
});

const decryptVaultSecretMock = jest.fn();

jest.mock('../utils/vaultClient', () => ({
  ...jest.requireActual('../utils/vaultClient'),
  decryptVaultSecret: (...args: unknown[]) => decryptVaultSecretMock(...args),
}));

import {
  HAUX_SETTINGS_DOC_ID,
  hauxConnectionForTenant,
  listConfiguredHauxTenants,
  parseHauxTenantConfig,
  readHauxTenantConfig,
} from '../haux/tenant-config';

const TENANT = 'tenant-acme';
const TENANT_URL = 'https://haux.acme.example/v1/connections/conn_acme/hooks';
const TENANT_SECRET = 'acme-connection-key';

/** The by-id GET response body the fake serves for a configured tenant. */
function settingsDoc(data: unknown): { data: unknown } {
  return { data };
}

beforeEach(() => {
  httpRequestMock.mockReset();
  decryptVaultSecretMock.mockReset();
  delete process.env.HAUX_HOOK_URL;
  delete process.env.HAUX_HOOK_SECRET;
});

afterEach(() => {
  delete process.env.HAUX_HOOK_URL;
  delete process.env.HAUX_HOOK_SECRET;
});

describe('listConfiguredHauxTenants: boot discovery', () => {
  it('finds the tenant whose settings document has the top-level id', async () => {
    httpRequestMock.mockResolvedValue(new Response(JSON.stringify({
      documents: [
        { id: HAUX_SETTINGS_DOC_ID, tenantId: TENANT, data: { connectionId: 'conn_a' } },
        { id: 'some-other/settings', tenantId: 'tenant-b', data: {} },
      ],
      total: 2,
    }), { status: 200 }));

    await expect(listConfiguredHauxTenants()).resolves.toEqual([TENANT]);
  });

  it('does not mistake a data.id match for the settings document', async () => {
    httpRequestMock.mockResolvedValue(new Response(JSON.stringify({
      documents: [{ id: 'other/doc', tenantId: TENANT, data: { id: HAUX_SETTINGS_DOC_ID } }],
      total: 1,
    }), { status: 200 }));

    await expect(listConfiguredHauxTenants()).resolves.toEqual([]);
  });
});

describe('parseHauxTenantConfig: the settings record narrows strictly', () => {
  it('accepts a well-formed record and trims its values', () => {
    const parsed = parseHauxTenantConfig({
      connectionId: ' conn_x ',
      hookUrl: ' https://haux.example/v1/connections/conn_x/hooks ',
      hauxOrigin: ' https://haux.example ',
    });
    expect(parsed).toEqual({
      connectionId: 'conn_x',
      hookUrl: 'https://haux.example/v1/connections/conn_x/hooks',
      hauxOrigin: 'https://haux.example',
    });
  });

  it('rejects a record missing the connectionId or the hookUrl', () => {
    expect(parseHauxTenantConfig({ hookUrl: 'https://haux.example/x' })).toBeNull();
    expect(parseHauxTenantConfig({ connectionId: 'conn_x' })).toBeNull();
    expect(parseHauxTenantConfig(null)).toBeNull();
    expect(parseHauxTenantConfig('nope')).toBeNull();
  });

  it('treats hauxOrigin as optional', () => {
    const parsed = parseHauxTenantConfig({ connectionId: 'conn_x', hookUrl: 'https://haux.example/x' });
    expect(parsed?.hauxOrigin).toBeUndefined();
  });
});

describe('resolution: the tenant config is the only source — env is never consulted', () => {
  it('resolves the stored hook URL and vault secret even with env vars set', async () => {
    process.env.HAUX_HOOK_URL = 'http://env-fallback/v1/connections/conn_env/hooks';
    process.env.HAUX_HOOK_SECRET = 'env-key';
    httpRequestMock.mockResolvedValue(new Response(
      JSON.stringify(settingsDoc({ connectionId: 'conn_acme', hookUrl: TENANT_URL })),
      { status: 200 },
    ));
    decryptVaultSecretMock.mockResolvedValue({ ok: true, plaintext: TENANT_SECRET });

    const conn = await hauxConnectionForTenant(TENANT);

    expect(conn).toEqual({ url: TENANT_URL, credential: TENANT_SECRET });
    // Environment variables are dead: resolution never reads them.
    expect(conn?.url).not.toBe('http://env-fallback/v1/connections/conn_env/hooks');
  });

  it('the settings read is scoped to the run tenant', async () => {
    httpRequestMock.mockResolvedValue(new Response(JSON.stringify({}), { status: 404 }));
    await readHauxTenantConfig(TENANT);
    const [url, init] = httpRequestMock.mock.calls[0] as [string, { method?: string }];
    // The by-id GET carries the tenant in the query string — the channel the
    // artifacts route honors for headerless service callers (documentTenant
    // reads req.query.tenantId). The server re-derives nothing else: this
    // query param IS the scope, so the URL shape is load-bearing.
    expect(init.method).toBe('GET');
    expect(url).toContain(`/api/artifacts/documents/${encodeURIComponent(HAUX_SETTINGS_DOC_ID)}`);
    expect(url).toContain(`tenantId=${encodeURIComponent(TENANT)}`);
  });

  it('a configured connection whose vault secret is unreadable resolves to null — never an unauthenticated push, never env', async () => {
    httpRequestMock.mockResolvedValue(new Response(
      JSON.stringify(settingsDoc({ connectionId: 'conn_acme', hookUrl: TENANT_URL })),
      { status: 200 },
    ));
    decryptVaultSecretMock.mockResolvedValue({ ok: false, status: 404 });
    process.env.HAUX_HOOK_URL = 'http://env-fallback/v1/connections/conn_env/hooks';
    process.env.HAUX_HOOK_SECRET = 'env-secret';

    const conn = await hauxConnectionForTenant(TENANT);

    // Skip entirely: an unauthenticated POST would 401 at Haux and leak run
    // metadata to the hook host, and falling to env would route tenant data
    // through the deployment-wide default beneath an explicit tenant config.
    expect(conn).toBeNull();

    delete process.env.HAUX_HOOK_URL;
    delete process.env.HAUX_HOOK_SECRET;
  });
});

describe('unconfigured → disabled (the only fallback is nothing)', () => {
  it('an unconfigured tenant resolves null — env vars change nothing', async () => {
    process.env.HAUX_HOOK_URL = 'http://env-fallback/v1/connections/conn_env/hooks';
    process.env.HAUX_HOOK_SECRET = 'env-key';
    httpRequestMock.mockResolvedValue(new Response(JSON.stringify({}), { status: 404 }));

    const conn = await hauxConnectionForTenant(TENANT);

    expect(conn).toBeNull();
  });

  it('a run with no tenant id resolves null without any lookup', async () => {
    process.env.HAUX_HOOK_URL = 'http://env-fallback/v1/connections/conn_env/hooks';
    process.env.HAUX_HOOK_SECRET = 'env-key';

    const conn = await hauxConnectionForTenant(undefined);

    expect(conn).toBeNull();
    expect(httpRequestMock).not.toHaveBeenCalled();
  });

  it('no tenant record resolves null — the disabled contract', async () => {
    httpRequestMock.mockResolvedValue(new Response(JSON.stringify({}), { status: 404 }));

    expect(await hauxConnectionForTenant(TENANT)).toBeNull();
  });
});

describe('degradation: a failed source is warn-and-skip, never a throw', () => {
  it('an unreachable artifacts service resolves null — disabled, not env', async () => {
    process.env.HAUX_HOOK_URL = 'http://env-fallback/v1/connections/conn_env/hooks';
    httpRequestMock.mockRejectedValue(new Error('connection refused'));

    expect(await hauxConnectionForTenant(TENANT)).toBeNull();
  });

  it('a malformed settings record resolves null — disabled, not env', async () => {
    process.env.HAUX_HOOK_URL = 'http://env-fallback/v1/connections/conn_env/hooks';
    httpRequestMock.mockResolvedValue(new Response(
      JSON.stringify(settingsDoc({ broken: true })),
      { status: 200 },
    ));

    expect(await hauxConnectionForTenant(TENANT)).toBeNull();
  });

  it('a vault decrypt that throws skips the push entirely — never an unauthenticated attempt', async () => {
    httpRequestMock.mockResolvedValue(new Response(
      JSON.stringify(settingsDoc({ connectionId: 'conn_acme', hookUrl: TENANT_URL })),
      { status: 200 },
    ));
    decryptVaultSecretMock.mockRejectedValue(new Error('vault down'));

    const conn = await hauxConnectionForTenant(TENANT);
    // Same contract as the refused-decrypt case above: a configured connection
    // whose secret cannot be read pushes nothing.
    expect(conn).toBeNull();
  });
});
