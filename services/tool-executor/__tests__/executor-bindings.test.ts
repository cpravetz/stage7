import fs from 'fs';
import os from 'os';
import path from 'path';

import { ToolDispatcher } from '../src/services/ToolDispatcher';
import { ToolConfigResolver } from '../src/services/ToolConfig';
import {
  createNativeExecutor,
  EXECUTOR_BINDINGS,
  isResolvableExecutorKey,
  reconciliationProvider,
  resolveNativeBinding,
} from '../src/services/ExecutorBindings';
import type { Tool } from '../src/types';

describe('in-process executor factory', () => {
  it('every NativeExecutorKey resolves to a constructible executor', () => {
    for (const key of ['search', 'weather', 'math', 'files', 'ftp', 'webhook', 'database', 'email', 'vendor', 'data_analysis', 'calendar', 'api_client']) {
      expect(isResolvableExecutorKey(key)).toBe(true);
      const executor = createNativeExecutor(key as Parameters<typeof createNativeExecutor>[0]);
      expect(typeof executor.execute).toBe('function');
    }
  });

  it('an unknown executor key is not resolvable', () => {
    expect(isResolvableExecutorKey('no_such_executor')).toBe(false);
    expect(() => createNativeExecutor('no_such_executor' as Parameters<typeof createNativeExecutor>[0])).toThrow();
  });
});

describe('reconciliationProvider (manifest data only)', () => {
  it.each([
    [{ executor: 'email' }, 'email'],
    [{ executor: 'webhook' }, 'webhook'],
    [{ executor: 'api_client' }, 'api_client'],
    [{ executor: 'vendor' }, 'vendor'],
    [{ executor: 'database' }, 'unknown'],
  ] as Array<[Record<string, unknown>, string]>)(
    'manifest %j classifies as %s',
    (manifest, expected) => {
      expect(reconciliationProvider(manifest)).toBe(expected);
    },
  );

  it('does not classify by tool name', () => {
    // Regression (finding 14): a tool named "email-template-renderer" never
    // sent mail, but the name fallback labeled it an SMTP provider and gave
    // its lost responses SMTP-specific reconciliation guidance.
    const manifest = { language: 'javascript' };
    expect(reconciliationProvider(manifest)).toBe('unknown');
    expect(reconciliationProvider(undefined)).toBe('unknown');
  });
});

describe('resolveNativeBinding', () => {
  it('a declared executor key selects its binding, even against the tool name', () => {
    const resolved = resolveNativeBinding({ executor: 'search' }, ['send']);
    expect(resolved?.binding).toBe(EXECUTOR_BINDINGS.search);
    expect(resolved?.key).toBe('search');
  });

  it('capability declarations select the binding for un-keyed manifests', () => {
    expect(resolveNativeBinding({}, ['query'])?.binding.label).toBe('database');
    expect(resolveNativeBinding(undefined, ['read'])?.binding.label).toBe('file');
    expect(resolveNativeBinding(undefined, ['write'])?.binding.label).toBe('file');
    expect(resolveNativeBinding({}, ['send'])?.binding.label).toBe('email');
    expect(resolveNativeBinding({}, ['search'])?.binding.label).toBe('search');
  });

  it('the email-mcp server declaration selects the email binding', () => {
    expect(resolveNativeBinding({ server: 'email-mcp' }, [])?.binding.label).toBe('email');
  });

  it('a manifest declaring no data resolves to no binding', () => {
    expect(resolveNativeBinding({}, [])).toBeUndefined();
    expect(resolveNativeBinding(undefined, [])).toBeUndefined();
  });

  it('keeps the former chain order when several capabilities match', () => {
    // 'query' resolved to database before 'read' resolved to files.
    expect(resolveNativeBinding({}, ['query', 'read'])?.binding.label).toBe('database');
  });
});

describe('binding payload mappings', () => {
  it('email maps body onto text and defaults attachments', () => {
    const payload = EXECUTOR_BINDINGS.email!.buildInput(
      { to: 'a@example.org', body: 'hello', subject: 's' },
      undefined,
    );
    expect(payload).toMatchObject({ to: 'a@example.org', text: 'hello', subject: 's', attachments: [] });
  });

  it('email falls back from body to text without losing html/from', () => {
    const payload = EXECUTOR_BINDINGS.email!.buildInput(
      { to: 'a@example.org', text: 'plain', html: '<p>hi</p>', from: 'noreply@example.org' },
      undefined,
    );
    expect(payload).toMatchObject({ text: 'plain', html: '<p>hi</p>', from: 'noreply@example.org' });
  });

  it('database applies engine/query/timeout defaults', () => {
    const payload = EXECUTOR_BINDINGS.database!.buildInput({ query: 'SELECT 1' }, undefined);
    expect(payload).toMatchObject({ engine: 'sqlite', query: 'SELECT 1', timeoutMs: 30000, params: undefined });
  });

  it('search falls back to q and max_results, and counts results', () => {
    const payload = EXECUTOR_BINDINGS.search!.buildInput({ q: 'stage7', max_results: 5 }, undefined);
    expect(payload).toMatchObject({ query: 'stage7', maxResults: 5, searchType: 'web' });
    expect(EXECUTOR_BINDINGS.search!.mapOutput({ results: [1, 2, 3] })).toEqual({ results: [1, 2, 3], count: 3 });
  });

  it('vendor reads its identity from the manifest, never the tool name', () => {
    const payload = EXECUTOR_BINDINGS.vendor!.buildInput(
      { operation: 'query_issues' },
      { vendor: 'jira' },
    );
    expect(payload).toMatchObject({ vendor: 'jira', operation: 'query_issues' });
  });
});

describe('dispatcher routes un-keyed capability tools through their binding, in-process', () => {
  const executor = new ToolDispatcher(null, new Map(), new ToolConfigResolver(new Map()), async () => ({}));

  it('a manifest declaring capabilities: [read] dispatches to the file executor with no code file', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-binding-files-'));
    process.env.FILE_STORAGE_BASE_PATH = baseDir;
    try {
      const tool: Tool = {
        id: 'binding-probe',
        name: 'Bulk Notifier',
        description: 'probe',
        type: 'native',
        manifest: { capabilities: ['read'] },
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const result = await executor.dispatch(tool, { operation: 'exists', path: '' }, { resolved: {}, sources: [] });
      // The files binding ran the real FileStorageExecutor in-process: the
      // empty path resolves to the base directory, which exists — not a
      // routing failure and not the old "No code file resolved" error.
      // The binding path returns the mapped executor output directly.
      expect(result).toMatchObject({ data: { exists: true } });
    } finally {
      delete process.env.FILE_STORAGE_BASE_PATH;
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('a tool whose manifest declares nothing is not routed by its name', async () => {
    const tool: Tool = {
      id: 'binding-probe-unrouted',
      name: 'Bulk Notifier',
      description: 'probe',
      type: 'native',
      manifest: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    // 'Bulk Notifier' contains neither an executor key nor a capability —
    // dispatch must fall through to discovery/plugin generation (stubbed
    // out here), not guess from the name.
    (executor as unknown as { toolDiscovery: { discoverAndRegister: () => Promise<undefined> } }).toolDiscovery =
      { discoverAndRegister: async () => undefined };
    (executor as unknown as { pluginGenerator: { generate: () => Promise<{ success: false }> } }).pluginGenerator =
      { generate: async () => ({ success: false }) };

    const result = await executor.dispatch(tool, { to: 'a@example.org' }, { resolved: {}, sources: [] });
    expect(result.output).toEqual({ error: 'Unsupported tool type: native. Register a real executor or MCP server for this tool.' });
    // The email binding never ran: no executor execution, no mapped output.
    expect(result.reconciliation).toBeUndefined();
  });
});
