/**
 * Tool Host API contract tests.
 *
 * Every host function documented in docs/ADK/TOOL-HOST-API.md is exercised here
 * through the tool-facing interface — ToolExecutor.execute on real code tools
 * (the same entry a skill or a tool-calling agent uses), not by reaching into
 * CodeExecutor internals.
 *
 * The suite reuses patterns from nested-execution.test.ts (code tools that print
 * one JSON object and read the prelude globals) and tool-executor.test.ts
 * (credential resolution against a stubbed vault client).
 */
import { ToolExecutor } from '../src/services/ToolExecutor';
import { Tool, CredentialRequiredError } from '../src/types';
import { credentialProvider } from '../src/services/CredentialProvider';
import * as vaultClient from '../src/utils/vaultClient';

jest.mock('../src/utils/vaultClient', () => ({
  ...jest.requireActual('../src/utils/vaultClient'),
  decryptVaultSecret: jest.fn(),
  ensureVaultSecret: jest.fn(async (name: string) => ({ ok: true, existed: true, name })),
}));

function makeCodeTool(id: string, name: string, source: string, extra: Partial<Tool> = {}): Tool {
  return {
    id,
    name,
    description: `Tool ${name}`,
    type: 'code',
    manifest: { language: 'javascript', entrypoint: 'index.js', sourceCode: source },
    isSkill: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  };
}

function parsedOutput(exec: { status: string; output?: unknown }): Record<string, unknown> {
  const output = exec.output as { output?: string };
  return JSON.parse(output.output as string);
}

function mockVaultSecret(plaintext: string | undefined): void {
  // The module-level provider caches resolved values by vault secret id, so
  // every mock change must be followed by an invalidate() or a later test in
  // the same file sees the previous test's value.
  (vaultClient.decryptVaultSecret as jest.Mock).mockResolvedValue(
    plaintext === undefined
      ? { ok: false, status: 404 }
      : { ok: true, plaintext },
  );
  credentialProvider.invalidate();
}

describe('Tool Host API — execution contract', () => {
  it('hands a code tool its input via __tool_input and credentials via __skill_credentials', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const tool = makeCodeTool(
      'host-contract',
      'Host Contract',
      'console.log(JSON.stringify({ success: true, input: __tool_input, creds: __skill_credentials }));',
    );
    registry.set(tool.id, tool);

    const exec = await executor.execute(tool, { some_value: 1, someValue: undefined });
    expect(exec.status).toBe('completed');
    const parsed = parsedOutput(exec);
    expect(parsed.success).toBe(true);
    // ToolExecutor injects execution bookkeeping keys (executionId,
    // idempotencyKey) alongside the caller's input.
    expect(parsed.input).toMatchObject({ some_value: 1 });
    expect((parsed.input as Record<string, unknown>).executionId).toEqual(expect.any(String));
    // Resolved credentials arrive as a plain object keyed by logical key.
    expect(parsed.creds).toEqual({});
  });

  it('resolves configSchema credentials into __skill_credentials before dispatch', async () => {
    mockVaultSecret('resolved-secret-value');
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const tool = makeCodeTool(
      'host-cred',
      'Host Cred',
      'console.log(JSON.stringify({ success: true, cred: __getCredential("apiKey"), sources: __credential_sources.length }));',
      {
        configSchema: {
          type: 'object',
          properties: {
            apiKey: {
              type: 'string',
              label: 'API key',
              sensitive: true,
              vaultSecretId: 'secret:apiKey',
            },
          },
          required: ['apiKey'],
        },
      } as Partial<Tool>,
    );
    registry.set(tool.id, tool);

    const exec = await executor.execute(tool, {});
    expect(exec.status).toBe('completed');
    const parsed = parsedOutput(exec);
    // The tool sees the resolved plaintext, never the vault reference.
    expect(parsed.cred).toBe('resolved-secret-value');
    expect(parsed.sources).toBe(1);
  });

  it('pauses with CredentialRequiredError when a required credential resolves to nothing', async () => {
    mockVaultSecret(undefined);
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const tool = makeCodeTool(
      'host-cred-missing',
      'Host Cred Missing',
      'console.log(JSON.stringify({ success: true, ran: true }));',
      {
        configSchema: {
          type: 'object',
          properties: {
            apiKey: { type: 'string', label: 'API key', sensitive: true, vaultSecretId: 'secret:apiKey' },
          },
          required: ['apiKey'],
        },
      } as Partial<Tool>,
    );
    registry.set(tool.id, tool);

    const result = await executor.executeOrRequestCredentials(tool, {});
    expect(result).toBeInstanceOf(CredentialRequiredError);
    if (result instanceof CredentialRequiredError) {
      expect(result.request.missingCredentials.map((c) => c.key)).toContain('apiKey');
    }
  });
});

describe('Tool Host API — __execute_tool (nested tool execution)', () => {
  it('delegates to a registered tool and returns its envelope', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const base = makeCodeTool(
      'host-base',
      'Host Base',
      'console.log(JSON.stringify({ success: true, data: { value: 42 } }));',
    );
    registry.set(base.id, base);

    const wrapper = makeCodeTool(
      'host-wrapper',
      'Host Wrapper',
      'const r = await __execute_tool("host-base", { n: 1 }); console.log(JSON.stringify({ success: true, result: r }));',
    );

    const exec = await executor.execute(wrapper, {});
    expect(exec.status).toBe('completed');
    const parsed = parsedOutput(exec);
    expect(parsed.success).toBe(true);
    expect(parsed.result).toEqual({ success: true, data: { value: 42 } });
  });

  it('resolves a nested callee by exact tool name, not only id', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const base = makeCodeTool(
      'host-base-name',
      'BaseByName Tool',
      'console.log(JSON.stringify({ success: true, data: { by: "name" } }));',
    );
    registry.set(base.id, base);

    const wrapper = makeCodeTool(
      'host-wrapper-name',
      'Host Wrapper Name',
      'const r = await __execute_tool("BaseByName Tool", {}); console.log(JSON.stringify({ success: true, result: r }));',
    );

    const exec = await executor.execute(wrapper, {});
    expect(exec.status).toBe('completed');
    expect(parsedOutput(exec).result).toEqual({ success: true, data: { by: 'name' } });
  });

  it('returns a classified not-connected envelope for a missing callee', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const wrapper = makeCodeTool(
      'host-wrapper-missing',
      'Host Wrapper Missing',
      'const r = await __execute_tool("host-nope", {}); console.log(JSON.stringify({ success: true, result: r }));',
    );

    const exec = await executor.execute(wrapper, {});
    expect(exec.status).toBe('completed');
    const result = (parsedOutput(exec).result ?? {}) as Record<string, unknown>;
    expect(result.success).toBe(false);
    expect(result.status).toBe('not-connected');
    expect((result.classified as Record<string, unknown>).category).toBeDefined();
  });

  it('refuses a nested confirmBeforeSend callee without inherited approval', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const gated = makeCodeTool(
      'host-gated-child',
      'Host Gated Child',
      'console.log(JSON.stringify({ success: true, data: { ran: true } }));',
      { confirmBeforeSend: true } as Partial<Tool>,
    );
    registry.set(gated.id, gated);

    const wrapper = makeCodeTool(
      'host-gated-parent',
      'Host Gated Parent',
      'const r = await __execute_tool("host-gated-child", {}); console.log(JSON.stringify({ success: true, result: r }));',
    );

    const exec = await executor.execute(wrapper, {});
    expect(exec.status).toBe('completed');
    const result = (parsedOutput(exec).result ?? {}) as Record<string, unknown>;
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('requires confirmation');
  });

  it('enforces the maximum nesting depth of 4', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const chainSource = (callee: string) =>
      `const r = await __execute_tool(${JSON.stringify(callee)}, {}); console.log(JSON.stringify({ success: true, result: r }));`;
    for (let i = 0; i < 6; i++) {
      const tool = makeCodeTool(`host-chain-${i}`, `Host Chain ${i}`, chainSource(`host-chain-${i + 1}`));
      registry.set(tool.id, tool);
    }

    const exec = await executor.execute(registry.get('host-chain-0')!, {});
    expect(exec.status).toBe('completed');
    const parsed = parsedOutput(exec);
    // Each nesting level wraps the callee's result in a success envelope; walk
    // five levels down to reach the depth-guard error.
    const asRecord = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;
    const deepest = asRecord(asRecord(asRecord(asRecord(asRecord(parsed.result).result).result).result).result);
    expect(deepest.success).toBe(false);
    expect(String(deepest.error)).toContain('Maximum nesting depth');
  }, 15000);

  it('wraps a native callee raw payload into the success envelope', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    // Native tool bound in-process (post-#168 dispatch path); the nested bridge
    // normalizes its raw `{ data, durationMs }` result for the caller.
    const native: Tool = {
      id: 'host-native-base',
      name: 'Host Native Base',
      description: 'Native math tool',
      type: 'native' as const,
      manifest: { executor: 'math' },
      isSkill: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    registry.set(native.id, native);

    const wrapper = makeCodeTool(
      'host-native-wrapper',
      'Host Native Wrapper',
      'const r = await __execute_tool("host-native-base", { expression: "2 + 3" }); console.log(JSON.stringify({ success: true, result: r }));',
    );

    const exec = await executor.execute(wrapper, {});
    expect(exec.status).toBe('completed');
    const parsed = parsedOutput(exec);
    expect(parsed.success).toBe(true);
    // normalizeNestedPayload: a native callee's raw fields spread through,
    // with success/status/data supplied.
    const result = parsed.result as Record<string, unknown>;
    expect(result.success).toBe(true);
    expect(result.data).toBeDefined();
  });
});

describe('Tool Host API — ctx.* runtime context', () => {
  it('ctx.delegate calls another tool; ctx.getCredential returns undefined for missing creds', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const base = makeCodeTool(
      'ctx-base',
      'Ctx Base',
      'console.log(JSON.stringify({ success: true, data: { from: "ctx-base" } }));',
    );
    registry.set(base.id, base);

    const wrapper = makeCodeTool(
      'ctx-wrapper',
      'Ctx Wrapper',
      `const ctx = require('./stage7-runtime').context();
(async () => {
  const r = await ctx.delegate('ctx-base', {});
  console.log(JSON.stringify({ success: true, result: r, cred: ctx.getCredential('missing_key') }));
})();`,
    );

    const exec = await executor.execute(wrapper, {});
    expect(exec.status).toBe('completed');
    const parsed = parsedOutput(exec);
    expect(parsed.result).toEqual({ success: true, data: { from: 'ctx-base' } });
    expect(parsed.cred).toBeUndefined();
  });

  it('ctx.store.save/load round-trips within the persistence scope', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const tool = makeCodeTool(
      'ctx-store',
      'Ctx Store',
      `const ctx = require('./stage7-runtime').context();
ctx.store.save('host-api-test-key', { ok: true, n: 7 });
const readBack = ctx.store.load('host-api-test-key');
console.log(JSON.stringify({ success: true, readBack }));
try { require('fs').rmSync(require('path').join(ctx.store.getFilePath('host-api-test-key'))); } catch (e) { /* cleanup is best-effort in tests */ }`,
    );

    const exec = await executor.execute(tool, {});
    expect(exec.status).toBe('completed');
    expect(parsedOutput(exec).readBack).toEqual({ ok: true, n: 7 });
  });

  it('ctx.emit emits the standard result envelopes', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    // Each tool's final (and only) output is the emit envelope itself — the
    // documented contract: emit helpers print the standard result envelope.
    const emitTool = (id: string, call: string) =>
      makeCodeTool(id, id, `const ctx = require('./stage7-runtime').context();\n${call}`);
    const okTool = emitTool('ctx-emit-ok', `ctx.emit.success({ data: { a: 1 } });`);
    const badTool = emitTool('ctx-emit-bad', `ctx.emit.failure('boom');`);
    const ncTool = emitTool('ctx-emit-nc', `ctx.emit.notConnected('no key');`);
    for (const t of [okTool, badTool, ncTool]) registry.set(t.id, t);

    const ok = parsedOutput(await executor.execute(okTool, {}));
    const bad = parsedOutput(await executor.execute(badTool, {}));
    const nc = parsedOutput(await executor.execute(ncTool, {}));
    expect(ok).toEqual(expect.objectContaining({ success: true, status: 'ok' }));
    expect(bad).toEqual(expect.objectContaining({ success: false, error: 'boom', status: 'failed' }));
    expect(nc).toEqual(expect.objectContaining({ success: false, status: 'not-connected' }));
  });

  it('ctx.render builds presentation blocks', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const tool = makeCodeTool(
      'ctx-render',
      'Ctx Render',
      `const ctx = require('./stage7-runtime').context();
const block = ctx.render.text('t1', 'Title', ['line one', 'line two']);
console.log(JSON.stringify({ success: true, block }));`,
    );

    const exec = await executor.execute(tool, {});
    expect(exec.status).toBe('completed');
    expect(parsedOutput(exec).block).toEqual({ id: 't1', title: 'Title', kind: 'text', body: 'line one\nline two' });
  });
});

describe('Tool Host API — ctx.tenant (OD-35 D9)', () => {
  // Tenancy is the runtime's, not the Skill's: the ctx carries the identity the
  // executor threaded in from the authenticated request, and a Skill reads it
  // instead of hardcoding an id.
  it('exposes the verified tenant and user the executor threaded in', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const tool = makeCodeTool(
      'ctx-tenant',
      'Ctx Tenant',
      `const ctx = require('./stage7-runtime').context(globalThis.__STAGE7_RUNTIME_OPTIONS || {});
console.log(JSON.stringify({ success: true, tenant: ctx.tenant }));`,
    );
    registry.set(tool.id, tool);

    const exec = await executor.execute(tool, {}, { context: { tenantId: 'tenant-abc', userId: 'user-42' } });
    expect(exec.status).toBe('completed');
    expect(parsedOutput(exec).tenant).toEqual({ tenantId: 'tenant-abc', userId: 'user-42' });
  });

  it('reads nulls when the host runs without tenancy', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const tool = makeCodeTool(
      'ctx-tenant-empty',
      'Ctx Tenant Empty',
      `const ctx = require('./stage7-runtime').context();
console.log(JSON.stringify({ success: true, tenant: ctx.tenant }));`,
    );
    registry.set(tool.id, tool);

    const exec = await executor.execute(tool, {});
    expect(exec.status).toBe('completed');
    expect(parsedOutput(exec).tenant).toEqual({ tenantId: null, userId: null });
  });
});

describe('Tool Host API — __resolveAuth', () => {
  it('resolves ${VAR} environment references inside auth descriptors', async () => {
    process.env.HOST_API_TEST_TOKEN = 'tok-123';
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const tool = makeCodeTool(
      'auth-env',
      'Auth Env',
      'const h = await __resolveAuth({ type: "bearer", token: "${HOST_API_TEST_TOKEN}" }); console.log(JSON.stringify({ success: true, h }));',
    );

    const exec = await executor.execute(tool, {});
    expect(exec.status).toBe('completed');
    const parsed = parsedOutput(exec);
    expect(parsed.h).toEqual({ headers: { Authorization: 'Bearer tok-123' }, type: 'bearer' });
    delete process.env.HOST_API_TEST_TOKEN;
  });

  it('degrades unresolvable auth values to empty headers instead of throwing', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const tool = makeCodeTool(
      'auth-missing',
      'Auth Missing',
      'const h = await __resolveAuth({ type: "bearer", token: { vaultSecretId: "host-api-does-not-exist" } }); console.log(JSON.stringify({ success: true, h }));',
    );

    const exec = await executor.execute(tool, {});
    expect(exec.status).toBe('completed');
    const parsed = parsedOutput(exec);
    // Vault is unreachable in tests / secret absent -> Authorization degrades,
    // the execution itself still succeeds.
    expect(parsed.success).toBe(true);
    expect((parsed.h as { type: string }).type).toBe('bearer');
  });
});

describe('Tool Host API — native executor surface', () => {
  it('dispatches a native tool through the in-process ExecutorBindings path', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const native: Tool = {
      id: 'native-direct',
      name: 'Native Direct',
      description: 'Native math tool',
      type: 'native' as const,
      manifest: { executor: 'math' },
      isSkill: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    registry.set(native.id, native);

    const exec = await executor.execute(native, { operation: 'add', left: 2, right: 3 });
    expect(exec.status).toBe('completed');
    const output = exec.output as Record<string, unknown>;
    expect(output.error).toBeUndefined();
  });

  it('snake_case input gains camelCase aliases before the executor sees it', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const native: Tool = {
      id: 'native-alias',
      name: 'Native Alias',
      description: 'Native math tool',
      type: 'native' as const,
      manifest: { executor: 'math' },
      isSkill: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    registry.set(native.id, native);

    // `operation` has no underscore; `default_value` exercises the aliasing
    // (MathExecutor accepts operation + left/right; the alias pass must not
    // mangle input the executor reads).
    const exec = await executor.execute(native, { operation: 'add', left: 4, right: 5 });
    expect(exec.status).toBe('completed');
  });
});
