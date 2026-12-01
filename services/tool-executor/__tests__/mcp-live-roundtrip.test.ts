/**
 * Live MCP round trip (spec 'Acceptance': Live MCP round trip).
 *
 * Spawns the repo's example stdio MCP server (examples/mcp-stdio-server/server.js)
 * as a REAL child process — no mocks on the wire — and walks the Executive
 * pipeline end to end through tool_executor:
 *
 *   register  — executor.registerMCPServer + a curated library source
 *   discover  — MCPToolDiscovery queries the source over live stdio
 *   integrate — curated pre-approval → grant → ToolIntegrator registers the tool
 *   execute   — ToolExecutor dispatches the integrated tool back to the child process
 *
 * Jest runs each test file in its own module registry, so isolating modules
 * after setting the store env vars gives this file its own grant/denial/audit
 * stores instead of the singletons the other suites hold.
 */

import path from 'path';
import fs from 'fs';

jest.setTimeout(30000);

const TMP_ROOT = `/tmp/stage7-mcp-live-roundtrip-${process.pid}`;
const SERVER_PATH = path.resolve(__dirname, '../../../examples/mcp-stdio-server/server.js');
const SOURCE_ID = 'example-stdio-live';

interface RoundTripModules {
  ToolRegistry: typeof import('../src/services/ToolRegistry').ToolRegistry;
  ToolStore: typeof import('../src/services/ToolStore').ToolStore;
  ToolExecutor: typeof import('../src/services/ToolExecutor').ToolExecutor;
  mcpToolExecutive: import('../src/services/MCPToolExecutive').MCPToolExecutive;
  mcpLibrarySourceRegistry: import('../src/services/MCPLibrarySourceRegistry').MCPLibrarySourceRegistry;
  mcpToolDiscovery: import('../src/services/MCPToolDiscovery').MCPToolDiscovery;
  setToolRegistry: typeof import('../src/services/ToolIntegrator').setToolRegistry;
}

let mods: RoundTripModules;
let registry: InstanceType<RoundTripModules['ToolRegistry']>;
let executor: InstanceType<RoundTripModules['ToolExecutor']>;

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
      ToolRegistry: require('../src/services/ToolRegistry').ToolRegistry,
      ToolStore: require('../src/services/ToolStore').ToolStore,
      ToolExecutor: require('../src/services/ToolExecutor').ToolExecutor,
      mcpToolExecutive: require('../src/services/MCPToolExecutive').mcpToolExecutive,
      mcpLibrarySourceRegistry: require('../src/services/MCPLibrarySourceRegistry').mcpLibrarySourceRegistry,
      mcpToolDiscovery: require('../src/services/MCPToolDiscovery').mcpToolDiscovery,
      setToolRegistry: require('../src/services/ToolIntegrator').setToolRegistry,
    } as RoundTripModules;
    /* eslint-enable @typescript-eslint/no-require-imports */
  });

  registry = new mods.ToolRegistry(new mods.ToolStore(path.join(TMP_ROOT, 'tool-store')));
  executor = new mods.ToolExecutor(registry.getMap());
  mods.mcpToolExecutive.setRegistry(registry);
  mods.setToolRegistry(registry);
});

afterAll(async () => {
  await mods.mcpToolDiscovery.disconnect();
  executor.unregisterMCPServer(SOURCE_ID);
  mods.mcpLibrarySourceRegistry.unregister(SOURCE_ID);
  mods.setToolRegistry(undefined);
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('live MCP round trip through tool_executor', () => {
  it('registers, discovers, integrates, and executes against a real stdio server', async () => {
    // --- register ---------------------------------------------------------
    mods.mcpLibrarySourceRegistry.register({
      id: SOURCE_ID,
      name: 'Example stdio MCP server',
      transport: 'local',
      config: { command: process.execPath, args: [SERVER_PATH] },
      tier: 'curated',
      enabled: true,
    });
    executor.registerMCPServer({
      id: SOURCE_ID,
      name: 'Example stdio MCP server',
      command: process.execPath,
      args: [SERVER_PATH],
    });

    // --- discover + integrate ----------------------------------------------
    // The curated tier pre-approves: discovery vets the tool over the live
    // stdio connection, the grant is issued, and the integrator registers it.
    const resolution = await mods.mcpToolExecutive.discoverAndRequestPermission({
      capability: 'echo a text message back',
      task: 'Live MCP round trip',
      actor: 'jest-integration',
      preApproveCurated: true,
    });

    expect(resolution.satisfied).toBe(true);
    expect(resolution.error).toBeUndefined();
    expect(resolution.tool).toBeDefined();
    expect(resolution.grant).toBeDefined();

    const integrated = resolution.tool!;
    expect(integrated.name).toBe('echo');
    expect((integrated.manifest as Record<string, unknown>).mcpSourceId).toBe(SOURCE_ID);
    expect(registry.get(integrated.id)).toBeDefined();

    // --- execute ------------------------------------------------------------
    const result = await executor.execute(integrated, { text: 'hello from stage7' });

    expect(result.error).toBeUndefined();
    const outputJson = JSON.stringify(result.output ?? result);
    expect(outputJson).toContain('Echo: hello from stage7');
  });

  it('leaves no registry entry after the grant is revoked', async () => {
    const resolution = await mods.mcpToolExecutive.discoverAndRequestPermission({
      capability: 'echo a text message back for revocation',
      task: 'Live MCP round trip — revocation',
      actor: 'jest-integration',
      preApproveCurated: true,
    });

    expect(resolution.satisfied).toBe(true);
    const grant = resolution.grant!;
    const tool = resolution.tool!;
    expect(registry.get(tool.id)).toBeDefined();

    const revoked = mods.mcpToolExecutive.revokeGrant(grant.id, 'jest-integration');
    expect(revoked).toBe(true);
    expect(registry.get(tool.id)).toBeUndefined();
  });
});
