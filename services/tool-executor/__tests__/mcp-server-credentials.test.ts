/**
 * Vault-backed MCP server credentials (spec 'GitHub MCP conversion': the
 * credentials gap is closed by a vault-backed credential flow for MCP servers
 * reusing CredentialProvider).
 *
 * Covers the pure substitution helper and the registration path that resolves
 * declared sources through CredentialProvider before any client is created.
 */

import fs from 'fs';
import path from 'path';

jest.setTimeout(30000);

const TMP_ROOT = `/tmp/stage7-mcp-credentials-${process.pid}`;

interface CredentialModules {
  substituteMcpCredentials: typeof import('../src/services/MCPClient').substituteMcpCredentials;
  ToolExecutor: typeof import('../src/services/ToolExecutor').ToolExecutor;
}

let mods: CredentialModules;

beforeAll(() => {
  process.env.TOOL_GRANT_STORE_DIR = path.join(TMP_ROOT, 'grants');
  process.env.TOOL_DENIAL_STORE_DIR = path.join(TMP_ROOT, 'denials');
  process.env.TOOL_AUDIT_LOG_DIR = path.join(TMP_ROOT, 'audit');
  process.env.TOOL_STORE_DIR = path.join(TMP_ROOT, 'tool-store');

  jest.isolateModules(() => {
    // require() is deliberate: the module registry is isolated so the grant/
    // denial/audit singletons construct AFTER the env vars above are set, and
    // static imports would load the real singletons before this hook runs.
    /* eslint-disable @typescript-eslint/no-require-imports */
    mods = {
      substituteMcpCredentials: require('../src/services/MCPClient').substituteMcpCredentials,
      ToolExecutor: require('../src/services/ToolExecutor').ToolExecutor,
    } as CredentialModules;
    /* eslint-enable @typescript-eslint/no-require-imports */
  });
});

afterAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('substituteMcpCredentials', () => {
  it('substitutes ${credentials.key} placeholders in env and headers', () => {
    const result = mods.substituteMcpCredentials(
      {
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${credentials.token}' },
        headers: { Authorization: 'Bearer ${credentials.token}' },
      },
      { token: 'ghp_secret' },
    );
    expect(result.missing).toBeUndefined();
    expect(result.env).toEqual({ GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_secret' });
    expect(result.headers).toEqual({ Authorization: 'Bearer ghp_secret' });
  });

  it('leaves values without placeholders untouched', () => {
    const result = mods.substituteMcpCredentials(
      { env: { HOME: '/tmp', MIXED: 'prefix-${credentials.k}-suffix' } },
      { k: 'v' },
    );
    expect(result.env).toEqual({ HOME: '/tmp', MIXED: 'prefix-v-suffix' });
  });

  it('reports the map and unresolved key when a placeholder does not resolve', () => {
    const result = mods.substituteMcpCredentials(
      { env: { TOKEN: '${credentials.token}' } },
      { other: 'value' },
    );
    expect(result.missing).toEqual({ map: 'env', key: 'token' });
    expect(result.env).toBeUndefined();
  });

  it('reports headers as missing when a header placeholder does not resolve', () => {
    const result = mods.substituteMcpCredentials(
      { headers: { Authorization: 'Bearer ${credentials.token}' } },
      {},
    );
    expect(result.missing).toEqual({ map: 'headers', key: 'token' });
  });
});

describe('registerMCPServerWithCredentials', () => {
  it('fails loudly when a declared credential cannot be resolved', async () => {
    const executor = new mods.ToolExecutor();
    await expect(
      executor.registerMCPServerWithCredentials({
        id: 'github-mcp-unresolved',
        name: 'GitHub MCP',
        url: 'http://127.0.0.1:1/',
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${credentials.token}' },
        credentials: [{ key: 'token', envVar: 'STAGE7_DEFINITELY_UNSET_GITHUB_TOKEN' }],
      }),
    ).rejects.toThrow(/could not be resolved/);
  });

  it('registers the server when every declared credential resolves', async () => {
    process.env.STAGE7_TEST_MCP_TOKEN = 'ghp_from_env';
    const executor = new mods.ToolExecutor();
    await expect(
      executor.registerMCPServerWithCredentials({
        id: 'github-mcp-resolved',
        name: 'GitHub MCP',
        url: 'http://127.0.0.1:1/',
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${credentials.token}' },
        credentials: [{ key: 'token', envVar: 'STAGE7_TEST_MCP_TOKEN' }],
      }),
    ).resolves.toBeUndefined();
    executor.unregisterMCPServer('github-mcp-resolved');
    delete process.env.STAGE7_TEST_MCP_TOKEN;
  });
});
