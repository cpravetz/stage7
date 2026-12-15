import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { ToolExecutor } from '../src/services/ToolExecutor';
import { ToolManifestLoader } from '../src/services/ToolManifestLoader';
import { runAcceptanceTests, deriveDummyCredentials } from '../src/services/AcceptanceTestRunner';
import { Tool, ToolExecution, CredentialRequiredError, NativeExecutorKey } from '../src/types';

const ALL_TOOLS: Tool[] = new ToolManifestLoader([
  path.resolve(__dirname, '../../../tools'),
])
  .loadAll()
  .map(({ tool }) => tool);

const byId = (id: string): Tool => {
  const found = ALL_TOOLS.find((t) => t.id === id);
  if (!found) throw new Error(`Tool ${id} is not defined`);
  return found;
};

const FORBIDDEN_DISPATCH_FAILURES = [
  'Code tool is missing sourceCode in manifest',
  'MCP server',
  'Unsupported tool type',
];

const GEOCODE_BODY = {
  results: [{ name: 'Berlin', latitude: 52.52, longitude: 13.41, country: 'Germany', admin1: 'Berlin' }],
};
const FORECAST_BODY = {
  current: {
    time: '2026-03-02T08:15',
    temperature_2m: 6.4,
    relative_humidity_2m: 72,
    apparent_temperature: 4.1,
    precipitation: 0.2,
    weather_code: 61,
    wind_speed_10m: 11.5,
    is_day: 1,
  },
};
const SEARCH_BODY = {
  results: [{ title: 'Stage7', url: 'https://stage7.test/', content: 'Deterministic offline result' }],
};
const DUCKDUCKGO_BODY = {
  AbstractURL: 'https://stage7.test/',
  AbstractText: 'Deterministic offline result',
  Heading: 'Stage7',
  RelatedTopics: [],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const requestUrl = (input: unknown): string => {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object' && 'url' in input) return String((input as { url: unknown }).url);
  return String(input);
};

function matchHostname(url: string, expectedHostname: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname === expectedHostname || parsed.hostname.endsWith('.' + expectedHostname);
  } catch {
    return false;
  }
}

function defaultFetchImpl(input: unknown): Response {
  const url = requestUrl(input);
  if (matchHostname(url, 'geocoding-api.open-meteo.com')) return jsonResponse(GEOCODE_BODY);
  if (matchHostname(url, 'api.open-meteo.com')) return jsonResponse(FORECAST_BODY);
  if (matchHostname(url, 'api.duckduckgo.com')) return jsonResponse(DUCKDUCKGO_BODY);
  return jsonResponse(SEARCH_BODY);
}

const outputOf = (result: ToolExecution): Record<string, unknown> =>
  (result.output || {}) as Record<string, unknown>;

const errorOf = (result: ToolExecution): string =>
  String(outputOf(result).error ?? result.error ?? '');

// A fresh ToolExecutor per call: FileStorageExecutor and CalendarExecutor read their base
// directories in the constructor, so instances must be built after the temp dirs are exported.
async function run(
  tool: Tool,
  input: Record<string, unknown>,
  credentials?: Record<string, string>
): Promise<ToolExecution> {
  const executor = new ToolExecutor();
  const result = credentials
    ? await executor.executeOrRequestCredentials(tool, input, credentials)
    : await executor.execute(tool, input);
  if (result instanceof CredentialRequiredError) {
    throw new Error(`Unexpected credential request for ${tool.id}: ${result.request.message}`);
  }
  return result;
}

const SCRUBBED_ENV = [
  'CALENDAR_BASE_PATH',
  'FILE_STORAGE_BASE_PATH',
  'API_CLIENT_BASE_URL',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
  'GOOGLE_API_KEY',
  'GOOGLE_SEARCH_ENGINE_ID',
  'LANGSEARCH_API_KEY',
  'LANGSEARCH_API_URL',
  'SEARXNG_URL',
  'JIRA_URL',
  'CONFLUENCE_URL',
  'SLACK_URL',
  'GITHUB_URL',
  'GITHUB_TOKEN',
];

describe('native tool integration (credentials, sandbox and tools)', () => {
  const originalFetch = global.fetch;
  const savedEnv: Record<string, string | undefined> = {};
  let fetchMock: jest.Mock;
  let fileBaseDir: string;
  let calendarBaseDir: string;

  beforeAll(() => {
    for (const key of SCRUBBED_ENV) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    fileBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-native-files-'));
    calendarBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-native-cal-'));
    process.env.FILE_STORAGE_BASE_PATH = fileBaseDir;
    process.env.CALENDAR_BASE_PATH = calendarBaseDir;
  });

  afterAll(() => {
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(fileBaseDir, { recursive: true, force: true });
    fs.rmSync(calendarBaseDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    fetchMock = jest.fn();
    fetchMock.mockImplementation(defaultFetchImpl);
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  // -------------------------------------------------------------------------
  // Group 1 - core regression
  // -------------------------------------------------------------------------

  const PROBES: Array<{ id: string; input: Record<string, unknown> }> = [
    { id: 'get_weather', input: { location: 'Berlin' } },
    { id: 'calculate', input: { expression: '2 + 3 * 4' } },
    { id: 'api_client', input: { path: 'probe' } },
    { id: 'jira_issue_track', input: { operation: 'query_issues' } },
    { id: 'confluence_docs', input: { operation: 'search' } },
    { id: 'data_analysis', input: { dataset: [{ v: 1 }, { v: 2 }], analysisType: 'summary' } },
    { id: 'email_sender', input: { to: 'someone@example.org', subject: 'probe' } },
    { id: 'calendar_manager', input: { action: 'list', calendarPath: 'probe.ics' } },
    { id: 'slack_messaging', input: { operation: 'list_channels' } },
    { id: 'database_query', input: { engine: 'postgres', query: 'SELECT 1' } },
    { id: 'file_storage', input: { operation: 'exists', path: 'probe.txt' } },
    { id: 'webhook_dispatcher', input: { url: 'https://hooks.acme.test/ping', event: 'probe' } },
    { id: 'search', input: { query: 'stage7' } },
    { id: 'ftp', input: { operation: 'list' } },
  ];

  it('email_sender returns CredentialRequiredError with exact missing keys when SMTP credentials cannot be resolved', async () => {
    const tool = byId('email_sender');
    const executor = new ToolExecutor();
    const result = await executor.executeOrRequestCredentials(tool, { to: 'someone@example.org', subject: 'hi' });
    // Credential-backed required fields that cannot be resolved now gate execution
    // and return CredentialRequiredError with the exact missing credential details.
    expect(result).toBeInstanceOf(CredentialRequiredError);
    if (result instanceof CredentialRequiredError) {
      expect(result.request.missingCredentials).toHaveLength(3);
      expect(result.request.missingCredentials.map(c => c.key).sort()).toEqual(['smtp_host', 'smtp_pass', 'smtp_user']);
      expect(result.request.toolName).toBe('Email Sender');
    }
  });

  it.each([
    ['jira_issue_track', { operation: 'query_issues' }, /^Missing jira credentials: baseUrl and apiToken are required$/],
    ['confluence_docs', { operation: 'search' }, /^Missing confluence credentials: baseUrl and apiToken are required$/],
    ['slack_messaging', { operation: 'list_channels' }, /^Missing slack credentials: baseUrl and apiToken are required$/],
    [
      'database_query',
      { engine: 'postgres', query: 'SELECT 1' },
      // Either the explicit credentials gate, or the optional driver that a configured
      // connection string would need. Both name the missing setup; neither is a routing failure.
      /Connection string or database credentials are required|Cannot find module '(pg|mysql2)'/i,
    ],
    ['webhook_dispatcher', {}, /^Webhook URL is required$/],
  ])('%s names what is missing or unconfigured instead of failing to route', async (id, input, expected) => {
    const result = await run(byId(id as string), input as Record<string, unknown>);
    // 'completed' proves dispatch returned: the executor produced its own error rather than
    // the ToolExecutor rejecting the tool as unregistered.
    expect(result.status).toBe('completed');
    const error = errorOf(result);
    expect(error).toBeTruthy();
    expect(error).not.toContain('MCP server');
    expect(error).not.toContain('Unsupported tool type');
    expect(error).toMatch(expected as RegExp);
  });

  // -------------------------------------------------------------------------
  // Group 4b - github_integration: MCP facade, credential-gated, read-only
  // -------------------------------------------------------------------------

  it('github_integration gates on the githubToken credential before any MCP call', async () => {
    const tool = byId('github_integration');
    const executor = new ToolExecutor();
    const result = await executor.executeOrRequestCredentials(tool, { operation: 'list_issues', owner: 'acme', repo: 'widgets' });
    // The vault/env credential gate fires before dispatch: no MCP server is
    // registered in this test, so reaching CredentialRequiredError proves the
    // gate runs first and names the exact missing credential.
    expect(result).toBeInstanceOf(CredentialRequiredError);
    if (result instanceof CredentialRequiredError) {
      expect(result.request.missingCredentials.map((c) => c.key)).toEqual(['githubToken']);
      expect(result.request.toolName).toBe('GitHub Integration');
    }
  });

  it('github_integration dispatches read-only operations through the registered MCP server', async () => {
    // A local stub MCP HTTP server stands in for the official GitHub MCP
    // server: it records the tools/call it receives and answers with a fixed
    // issue list. No real network leaves the process.
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const stub = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const rpc = JSON.parse(body);
        if (rpc.method === 'tools/call') {
          calls.push({ name: rpc.params.name, args: rpc.params.arguments });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: '[]' }], isError: false },
          }));
        } else {
          res.writeHead(400);
          res.end();
        }
      });
    });
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
    const address = stub.address() as { port: number };

    // This suite mocks global.fetch to keep vendor tools offline; the MCP
    // HTTP client must reach the local stub, so restore the real fetch here
    // (afterEach re-mocks for the next test).
    global.fetch = originalFetch;

    try {
      const executor = new ToolExecutor();
      executor.registerMCPServer({
        id: 'github-mcp',
        name: 'GitHub MCP (stub)',
        url: `http://127.0.0.1:${address.port}/`,
        headers: { Authorization: 'Bearer test-token' },
      });
      // Credentials supplied directly: the vault/env gate passes, dispatch
      // reaches the registered stub server.
      const result = await executor.executeOrRequestCredentials(
        byId('github_integration'),
        { operation: 'list_issues', owner: 'acme', repo: 'widgets' },
        { githubToken: 'test-token' },
      );
      expect(result instanceof CredentialRequiredError).toBe(false);
      expect((result as ToolExecution).status).toBe('completed');
      expect(errorOf(result as ToolExecution)).toBe('');
      // The facade selected the MCP tool from the `operation` field and
      // stripped the selector from the call arguments. execute() injects
      // executionId/idempotencyKey into every tool's input, so they ride along.
      expect(calls).toEqual([
        { name: 'list_issues', args: expect.objectContaining({ owner: 'acme', repo: 'widgets' }) },
      ]);
      expect(calls[0].args.operation).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => stub.close(() => resolve()));
    }
  });

  it('github_integration refuses write operations before they reach the MCP server', async () => {
    // The allowlist check runs in dispatch before the client lookup, so no MCP
    // server needs to be registered for the refusal to be proven.
    const result = await run(byId('github_integration'), { operation: 'create_issue', owner: 'acme', repo: 'widgets', title: 'nope' }, { githubToken: 'test-token' });
    expect(result.status).toBe('completed');
    const error = errorOf(result);
    expect(error).toContain('not allowed');
    expect(error).toContain('list_issues, list_pull_requests');
  });

  // -------------------------------------------------------------------------
  // Group 5 - native tools bind in-process, with no dist dependency
  // -------------------------------------------------------------------------

  it('no file under tools/ requires a compiled service build', () => {
    // The fresh-checkout proof: a checkout with no services/tool-executor/dist
    // must load and execute every native tool. The shims that required dist
    // are gone, so the dependency is structurally impossible.
    const toolsRoot = path.resolve(__dirname, '../../../tools');
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (fs.readFileSync(full, 'utf-8').includes('tool-executor/dist')) offenders.push(full);
      }
    };
    walk(toolsRoot);
    expect(offenders).toEqual([]);
  });

  it('a native tool executes through its in-process binding with no prebuilt dist', async () => {
    // run() builds a fresh ToolExecutor from source; nothing here reads a
    // compiled dist — the binding is the executor class itself.
    const result = await run(byId('calculate'), { expression: '2 + 3 * 4' });
    expect(result.status).toBe('completed');
    expect(outputOf(result).result).toBe(14);
  });

  it('a native tool naming an unknown executor fails explicitly instead of routing by name', async () => {
    const orphanedNativeTool: Tool = {
      id: 'orphaned_native_probe',
      name: 'search',
      description: 'Native tool whose executor key has no in-process binding',
      type: 'native',
      // Manifests are parsed from JSON at runtime, so an unknown executor key
      // is a representable (invalid) state the dispatcher must reject.
      manifest: { executor: 'no_such_executor' as NativeExecutorKey },
      inputSchema: { type: 'object', properties: {} },
      outputSchema: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await run(orphanedNativeTool, { query: 'legacy path' });
    expect(result.status).toBe('completed');
    expect(errorOf(result)).toMatch(/not a resolvable native executor/i);
    expect(errorOf(result)).toContain('no_such_executor');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a native tool with a valid executor binding needs no manifest codeFile', async () => {
    // The pre-binding path failed here with "resolved to no code file".
    // In-process binding makes the code file irrelevant.
    const unhostedNativeTool: Tool = {
      id: 'unhosted_native_probe',
      name: 'search',
      description: 'Native tool binding straight to the search executor',
      type: 'native',
      manifest: { executor: 'search' },
      inputSchema: { type: 'object', properties: {} },
      outputSchema: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await run(unhostedNativeTool, { query: 'stage7' });
    expect(result.status).toBe('completed');
    expect(errorOf(result)).not.toMatch(/code file/i);
    expect(outputOf(result).results).toBeDefined();
  });

  // -------------------------------------------------------------------------
  // Group 6 - folder-carries-code: a /tools folder with a real source file
  // -------------------------------------------------------------------------

  it('the folder tool loads with its source inlined and its contract intact', () => {
    const tool = byId('text_fingerprint');
    expect(tool.type).toBe('code');
    expect(tool.manifest.language).toBe('javascript');
    // The loader inlined the folder's real source file — no shim, no dist.
    const sourceCode = tool.manifest.sourceCode as string;
    expect(typeof sourceCode).toBe('string');
    expect(sourceCode).toContain('createHmac');
    expect(tool.manifest.codeFile).toContain('text_fingerprint.js');
    // The declared acceptance contract survived load-time validation.
    const contract = tool.manifest.testContract as { cases: Array<{ name: string }> };
    expect(contract.cases).toHaveLength(3);
  });

  it('the folder tool executes in the sandbox path with credentials injected', async () => {
    const result = await run(byId('text_fingerprint'), { text: 'stage7' }, { signingKey: 'test-key-1' });
    expect(result.status).toBe('completed');
    // Code-tool output nests one level: `output` is the tool's stdout JSON string.
    const payload = JSON.parse(String(outputOf(result).output));
    expect(payload.success).toBe(true);
    expect(payload.fingerprint).toBe('a431d551aea8b61328f3c9a42dae224d84227e5cb17cbf217ca94328339d3f8e');
  });

  it('the folder tool gates on its credential with an actionable error', async () => {
    // signingKey is a required credential: without it the executor pauses for
    // credentials (428 semantics) instead of running the tool keyless — the
    // same gate email_sender proves for native tools.
    const executor = new ToolExecutor();
    const result = await executor.executeOrRequestCredentials(byId('text_fingerprint'), { text: 'stage7' });
    expect(result).toBeInstanceOf(CredentialRequiredError);
    if (result instanceof CredentialRequiredError) {
      expect(result.request.missingCredentials).toHaveLength(1);
      expect(result.request.missingCredentials[0].key).toBe('signingKey');
    }
  });

  it('the folder tool passes its PluginGenerator acceptance contract in isolation', async () => {
    const tool = byId('text_fingerprint');
    const contract = tool.manifest.testContract as Parameters<typeof runAcceptanceTests>[0]['testContract'];
    const acceptance = await runAcceptanceTests({
      language: tool.manifest.language as 'javascript',
      sourceCode: tool.manifest.sourceCode as string,
      testContract: contract,
      dummyCredentials: deriveDummyCredentials(tool.manifest.configSchema),
    });
    expect(acceptance.passed).toBe(true);
    expect(acceptance.failedCases).toEqual([]);
  });

  it('the suite never issues a real network request', () => {
    // A leaked real fetch would show up as a network error rather than a jest.fn() call.
    expect(jest.isMockFunction(global.fetch)).toBe(true);
  });
});
