import http from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import request from 'supertest';
import { asyncHandler, errorHandler, requestId, Stage7Error } from '@stage7/shared';
import { SERVICE_API_KEY_ENV, SERVICE_ID_ENV, mintServiceToken, resetServiceTokenCache, serviceCredentials } from '../utils/serviceToken';
import { assertVaultBaseUrl, listVaultSecretNames } from '../utils/vaultClient';

/**
 * OD-19 D3: credential resolution must fail with typed, operation-specific
 * Stage7Errors (503 unconfigured identity naming env VAR NAMES, never values;
 * 502 for token-mint and vault failures) instead of plain Errors that reach
 * clients as the generic mask — or worse, as raw messages on un-gated paths.
 */

const listen = (server: http.Server) => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
const url = (server: http.Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const unreachableUrl = 'http://127.0.0.1:1'; // reserved port: connection refused immediately

describe('credential resolution errors are typed (OD-19 D3)', () => {
  const previousEnv = process.env.NODE_ENV;

  beforeEach(() => {
    process.env.NODE_ENV = 'production';
    resetServiceTokenCache();
  });

  afterEach(() => {
    process.env.NODE_ENV = previousEnv;
    resetServiceTokenCache();
    jest.restoreAllMocks();
  });

  it('throws a typed 503 naming env var names (never values) when service identity is unconfigured', () => {
    expect(() => serviceCredentials({} as NodeJS.ProcessEnv)).toThrow(Stage7Error);
    try {
      serviceCredentials({} as NodeJS.ProcessEnv);
    } catch (err) {
      const typed = err as Stage7Error;
      expect(typed.statusCode).toBe(503);
      expect(typed.message).toContain(SERVICE_ID_ENV);
      expect(typed.message).toContain(SERVICE_API_KEY_ENV);
      expect(typed.message).not.toContain('=');
    }
  });

  it('throws a typed 502 when the auth service rejects token minting', async () => {
    const auth = http.createServer((_q, res) => {
      res.writeHead(500);
      res.end();
    });
    await listen(auth);
    try {
      await expect(
        mintServiceToken(
          { serviceId: 'svc-od19', apiKey: 'key-od19' },
          url(auth),
        ),
      ).rejects.toThrow(Stage7Error);
      await mintServiceToken({ serviceId: 'svc-od19', apiKey: 'key-od19' }, url(auth)).catch((err: Stage7Error) => {
        expect(err.statusCode).toBe(502);
        expect(err.message).toBe('Service token minting failed');
        expect(err.details).toMatchObject({ status: 500 });
      });
    } finally {
      await new Promise<void>((resolve) => auth.close(() => resolve()));
    }
  });

  it('throws a typed 502 when token minting cannot reach the auth service at all', async () => {
    await expect(
      mintServiceToken({ serviceId: 'svc-od19', apiKey: 'key-od19' }, unreachableUrl),
    ).rejects.toThrow(Stage7Error);
  });

  it('throws a typed 502 when the vault URL is not a usable HTTP(S) URL', () => {
    expect(() => assertVaultBaseUrl('not-a-url')).toThrow(Stage7Error);
    try {
      assertVaultBaseUrl('http://user:pass@vault:4000');
    } catch (err) {
      expect((err as Stage7Error).statusCode).toBe(502);
      expect((err as Stage7Error).message).not.toContain('user:pass');
    }
  });

  it('throws a typed 502 when the vault is unreachable during credential lookup', async () => {
    const auth = http.createServer((_q, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, token: 'fake-od19-test-token' }));
    });
    await listen(auth);
    const prevAuth = process.env.AUTH_URL;
    const prevVault = process.env.VAULT_URL;
    const prevId = process.env[SERVICE_ID_ENV];
    const prevKey = process.env[SERVICE_API_KEY_ENV];
    process.env.AUTH_URL = url(auth);
    process.env.VAULT_URL = unreachableUrl;
    // A service identity must exist for minting to succeed; otherwise the failure
    // is the local 503 (no identity), not the unreachable vault this test is about.
    process.env[SERVICE_ID_ENV] = 'tool-executor';
    process.env[SERVICE_API_KEY_ENV] = 'test-key';
    resetServiceTokenCache();
    try {
      await expect(listVaultSecretNames()).rejects.toThrow(Stage7Error);
      await listVaultSecretNames().catch((err: Stage7Error) => {
        expect(err.statusCode).toBe(502);
        expect(err.message).toBe('Vault is unreachable');
      });
    } finally {
      if (prevAuth === undefined) delete process.env.AUTH_URL; else process.env.AUTH_URL = prevAuth;
      if (prevVault === undefined) delete process.env.VAULT_URL; else process.env.VAULT_URL = prevVault;
      if (prevId === undefined) delete process.env[SERVICE_ID_ENV]; else process.env[SERVICE_ID_ENV] = prevId;
      if (prevKey === undefined) delete process.env[SERVICE_API_KEY_ENV]; else process.env[SERVICE_API_KEY_ENV] = prevKey;
      resetServiceTokenCache();
      await new Promise<void>((resolve) => auth.close(() => resolve()));
    }
  });

  it('reports a missing service identity as a local 503 instead of masking it as an unreachable vault', async () => {
    // Regression: the old lookup caught every failure, including the mint's
    // "no service identity" error, and reported it as an unreachable vault.
    // A valid token holder then saw an unrelated vault error instead of the
    // actionable configuration problem.
    const prevAuth = process.env.AUTH_URL;
    const prevVault = process.env.VAULT_URL;
    const prevId = process.env[SERVICE_ID_ENV];
    const prevKey = process.env[SERVICE_API_KEY_ENV];
    process.env.AUTH_URL = unreachableUrl;
    process.env.VAULT_URL = unreachableUrl;
    delete process.env[SERVICE_ID_ENV];
    delete process.env[SERVICE_API_KEY_ENV];
    resetServiceTokenCache();
    try {
      await listVaultSecretNames().catch((err: Stage7Error) => {
        expect(err.statusCode).toBe(503);
        expect(err.message).toContain(SERVICE_ID_ENV);
      });
    } finally {
      if (prevAuth === undefined) delete process.env.AUTH_URL; else process.env.AUTH_URL = prevAuth;
      if (prevVault === undefined) delete process.env.VAULT_URL; else process.env.VAULT_URL = prevVault;
      if (prevId === undefined) delete process.env[SERVICE_ID_ENV]; else process.env[SERVICE_ID_ENV] = prevId;
      if (prevKey === undefined) delete process.env[SERVICE_API_KEY_ENV]; else process.env[SERVICE_API_KEY_ENV] = prevKey;
      resetServiceTokenCache();
    }
  });

  it('surfaces the typed credential errors through the tool-executor route stack', async () => {
    const app = express();
    app.use(express.json());
    app.use(requestId());
    app.get('/__od19_probe_unconfigured', asyncHandler(async () => {
      serviceCredentials({} as NodeJS.ProcessEnv);
    }));
    app.get('/__od19_probe_vault', asyncHandler(async () => {
      assertVaultBaseUrl('not-a-url');
    }));
    app.use(errorHandler());

    const unconfigured = await request(app).get('/__od19_probe_unconfigured');
    expect(unconfigured.status).toBe(503);
    expect(unconfigured.body).toMatchObject({ success: false, statusCode: 503 });
    expect(unconfigured.body.error).toContain(SERVICE_ID_ENV);
    expect(typeof unconfigured.body.requestId).toBe('string');

    const vault = await request(app).get('/__od19_probe_vault');
    expect(vault.status).toBe(502);
    expect(vault.body).toMatchObject({ success: false, statusCode: 502 });
    expect(vault.body.error).toContain('Vault is unreachable');
  });
});
