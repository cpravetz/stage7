import request from 'supertest'
import express, { Application } from 'express'
import fs from 'fs'
import { ToolRegistry } from '../src/services/ToolRegistry'
import { ToolExecutor } from '../src/services/ToolExecutor'
import { PluginGenerator } from '../src/services/PluginGenerator'
import { CodeExecutor } from '../src/executors/CodeExecutor'
import { Tool, PluginGenerationRequest, CredentialRequiredError, ConfirmationRequiredError } from '../src/types'
import toolsRouter from '../src/routes/tools'
import { ToolNotFoundError, ValidationError } from '../src/utils/errors'
import { eventSkills } from '../src/assistants/event/index'
import { pluginGenerator as routePluginGenerator, toolRegistry as routeToolRegistry } from '../src/utils/sharedInstance'
import { mcpToolExecutive } from '../src/services/MCPToolExecutive'
import type { SandboxExecutionDriver } from '../src/runners/SandboxExecutionDriver'
import { requireIsolationRuntime } from './requireIsolationRuntime'

const app: Application = express()
app.use(express.json())
app.use('/api', toolsRouter)

// Error handling middleware (same as index.ts)
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof ToolNotFoundError) {
    return res.status(404).json({ success: false, error: err.message, statusCode: 404 });
  }
  if (err instanceof ValidationError) {
    return res.status(400).json({ success: false, error: err.message, statusCode: 400 });
  }
  res.status(500).json({ success: false, error: err?.message || 'Internal server error', statusCode: 500 });
});

const registry = new ToolRegistry()
const executor = new ToolExecutor()
const generator = new PluginGenerator()
let generatedSourceCode = `import json
print(json.dumps({ "sum": __tool_input["left"] + __tool_input["right"] }))`
let repairedSourceCode = generatedSourceCode
const generatedPluginSystemPrompts: string[] = []
const originalFetch = global.fetch;
beforeAll(() => {
  // This suite exercises the real bwrap isolation path; fail fast with the
  // missing dependency named instead of opaque result.success=false failures.
  requireIsolationRuntime();
  global.fetch = jest.fn(async (url: any, init: any) => {
    const urlStr = String(url);
    if (urlStr.includes('/api/brain/complete')) {
      const body = JSON.parse(init.body);
      if (typeof body.systemPrompt === 'string' && body.systemPrompt.includes('You are a senior engineer generating production-ready plugins')) {
        generatedPluginSystemPrompts.push(body.systemPrompt);
      }
      if (typeof body.systemPrompt === 'string' && body.systemPrompt.includes('Create small, deterministic input/output tests')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            content: JSON.stringify({
              description: 'Verify the calculator adds two integers.',
              cases: [{
                name: 'adds two integers',
                input: { left: 19, right: 23 },
                expectedOutput: { sum: 42 },
              }],
            }),
            requestId: 'brain-test-contract',
          }),
          text: async () => '',
        } as any;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: JSON.stringify({
            id: `plugin_${Date.now()}`,
            name: 'calculator',
            description: typeof body.prompt === 'string' ? body.prompt.slice(0, 1000) : '',
            type: 'code',
            language: 'python',
            entrypoint: 'main.py',
            sourceCode: body.prompt.includes('could not be used as the plugin JSON object')
              ? repairedSourceCode
              : generatedSourceCode,
            requirements: [],
            configSchema: {},
            inputs: {},
            outputs: {},
          }),
          model: 'brain-selected-model',
          provider: 'openrouter',
          tokensUsed: 100,
        }),
        text: async () => '',
      } as any;
    }
    if (urlStr.includes('/api/brain/complaint')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ recorded: true }),
        text: async () => '',
      } as any;
    }
    return originalFetch(url, init);
  });
});
afterAll(() => {
  global.fetch = originalFetch;
});

describe('ToolExecutor', () => {
  const serviceAuthEnv: Record<string, string> = {
    TOOL_EXECUTOR_SERVICE_ID: 'tool-executor-test',
    TOOL_EXECUTOR_SERVICE_API_KEY: 'test-api-key',
  };
  const codeTool: Tool = {
    id: 'tool-code-1',
    name: 'Code Runner',
    description: 'Run code',
    type: 'code',
    manifest: {
      language: 'javascript',
      entrypoint: 'index.js',
      sourceCode: 'console.log("hello");',
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  }
  describe('Approval Summary Generation', () => {
    it('should generate an approval summary for a tool with confirmBeforeSend=true', () => {
      const confirmingTool: Tool = {
        id: 'tool-approval-1',
        name: 'Delete Patient Record',
        description: 'Delete a patient record',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: 'console.log("delete");',
          action: 'delete',
        },
        confirmBeforeSend: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const summary = executor.generateApprovalSummary(confirmingTool, { patient: 'P12345', reason: 'cleanup' });

      expect(summary.toolName).toBe('Delete Patient Record');
      expect(summary.toolId).toBe('tool-approval-1');
      expect(summary.action).toBe('delete');
      expect(summary.object).toBe('P12345');
      expect(summary.scope).toEqual({ patient: 'P12345', reason: 'cleanup' });
      expect(summary.confirmBeforeSend).toBe(true);
      expect(summary.requiresConfirmation).toBe(true);
      expect(summary.dryRun).toBe(false);
    });

    it('should extract the first available object key from known list', () => {
      const tool: Tool = {
        id: 'tool-approval-2',
        name: 'Create Campaign',
        description: 'Create a campaign',
        type: 'code',
        manifest: { system: 'marketing', action: 'create' },
        confirmBeforeSend: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const summary = executor.generateApprovalSummary(tool, { campaign: 'C999', lead: 'L1' });

      expect(summary.object).toBe('C999');
      expect(summary.action).toBe('create');
    });

    it('should correctly identify dryRun state from input', () => {
      const tool: Tool = {
        id: 'tool-approval-3',
        name: 'Send Email',
        description: 'Send an email',
        type: 'code',
        manifest: { action: 'send' },
        confirmBeforeSend: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const summary = executor.generateApprovalSummary(tool, { to: 'a@b.com', dryRun: true });

      expect(summary.dryRun).toBe(true);
      expect(summary.requiresConfirmation).toBe(true);
      expect(summary.scope).toEqual({ to: 'a@b.com' });
    });

    it('should include summary in ConfirmationRequiredError when thrown', async () => {
      const confirmingTool: Tool = {
        id: 'tool-approval-4',
        name: 'Delete Ticket',
        description: 'Delete a ticket',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: 'console.log("delete");',
        },
        confirmBeforeSend: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      try {
        await executor.execute(confirmingTool, { ticket: 'T-1' });
        throw new Error('Should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(ConfirmationRequiredError);
        const confirmationError = err as ConfirmationRequiredError;
        expect(confirmationError.summary).toBeDefined();
        expect(confirmationError.summary?.toolName).toBe('Delete Ticket');
        expect(confirmationError.summary?.object).toBe('T-1');
        expect(confirmationError.summary?.requiresConfirmation).toBe(true);
      }
    });
  });
  it('should execute a code tool successfully', async () => {
    const execution = await executor.execute(codeTool, {})
    expect(execution.status).toBe('completed')
    expect(execution.output).toBeDefined()
    expect(execution.toolId).toBe(codeTool.id)
  })
  it('resolves schema-marked Vault inputs only for tool execution and redacts the result', async () => {
    const previousFetch = global.fetch
    for (const [key, value] of Object.entries(serviceAuthEnv)) process.env[key] = value
    // The vault requires service-token auth: the mock answers the auth
    // service's mint endpoint and the vault's decrypt endpoint per-URL.
    global.fetch = jest.fn(async (url: string | URL | Request) => {
      const target = String(url)
      if (target.includes('/api/auth/')) {
        return { ok: true, status: 200, json: async () => ({ success: true, token: 'test-service-token' }) } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ plaintext: 'private-token' }),
      } as Response
    })
    const testExecutor = new ToolExecutor()
    const sandbox: SandboxExecutionDriver = {
      execute: async (options) => ({
        success: true,
        output: JSON.stringify({ received: options.input?.token }),
      }),
    }
    Object.defineProperty((testExecutor as any).dispatcher, 'sandboxDriver', { value: sandbox })
    const secretTool: Tool = {
      ...codeTool,
      inputSchema: {
        type: 'object',
        properties: {
          token: { type: 'string', 'x-stage7-secret': true, format: 'password', writeOnly: true },
        },
      },
    }

    try {
      const execution = await testExecutor.executeOrRequestCredentials(secretTool, { token: 'vault://secret-123' })
      expect(execution).not.toBeInstanceOf(CredentialRequiredError)
      if (execution instanceof CredentialRequiredError) return
      expect(execution.status).toBe('completed')
      expect(execution.input).toEqual({ token: 'vault://secret-123' })
      expect(JSON.parse(String((execution.output as { output?: string }).output))).toEqual({ received: '[REDACTED]' })
      const vaultRequests = (global.fetch as jest.Mock).mock.calls
        .map((call) => String(call[0]))
        .filter((url) => url.includes('/api/vault/'))
      expect(vaultRequests).toEqual(['http://vault:4000/api/vault/secrets/secret-123/decrypt'])
    } finally {
      global.fetch = previousFetch
      for (const key of Object.keys(serviceAuthEnv)) delete process.env[key]
    }
  })
  it('stores schema-marked secret outputs in Vault and returns only a reference', async () => {
    const previousFetch = global.fetch
    for (const [key, value] of Object.entries(serviceAuthEnv)) process.env[key] = value
    const storedBodies: Array<Record<string, unknown>> = []
    global.fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      if (target.includes('/api/auth/')) {
        return { ok: true, status: 200, json: async () => ({ success: true, token: 'test-service-token' }) } as Response
      }
      // The vault-store bodies are the assertion; other inter-service POSTs
      // (e.g. the Haux tenant-config settings search, OD-54 D2) are not.
      if (target.includes('/api/vault/secrets')) {
        storedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      }
      return {
        ok: true,
        status: 201,
        json: async () => ({ id: 'output-secret-456' }),
      } as Response
    })
    const testExecutor = new ToolExecutor()
    const sandbox: SandboxExecutionDriver = {
      execute: async () => ({ success: true, output: JSON.stringify({ apiKey: 'generated-secret' }) }),
    }
    Object.defineProperty((testExecutor as any).dispatcher, 'sandboxDriver', { value: sandbox })
    const secretOutputTool: Tool = {
      ...codeTool,
      outputSchema: {
        type: 'object',
        properties: {
          apiKey: { type: 'string', 'x-stage7-secret': true },
        },
      },
    }

    try {
      const execution = await testExecutor.executeOrRequestCredentials(
        secretOutputTool,
        {},
        undefined,
        { context: { tenantId: 'tenant-1' } },
      )
      expect(execution).not.toBeInstanceOf(CredentialRequiredError)
      if (execution instanceof CredentialRequiredError) return
      expect(execution.status).toBe('completed')
      expect(JSON.parse(String((execution.output as { output?: string }).output))).toEqual({ apiKey: 'vault://output-secret-456' })
      expect(storedBodies).toEqual([{
        name: `tool-${secretOutputTool.id}-apiKey`,
        plaintext: 'generated-secret',
        tenantId: 'tenant-1',
      }])
    } finally {
      global.fetch = previousFetch
      for (const key of Object.keys(serviceAuthEnv)) delete process.env[key]
    }
  })
  it('should attempt discovery and generation for unsupported tool type', async () => {
    const unsupportedTool: Tool = {
      id: 'tool-unknown',
      name: 'Unknown Tool',
      description: 'Unknown',
      type: 'mcp',
      manifest: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const execution = await executor.execute(unsupportedTool, {})
    expect(execution.status).toBe('failed')
    expect(execution.error).toBeDefined()
    expect(execution.toolId).toBe('tool-unknown')
  })
  it('should resolve credentials using logical keys from credentialSource', async () => {
    const credentialTool: Tool = {
      id: 'tool-cred-1',
      name: 'Credential Tool',
      description: 'Tool with credentialSource',
      type: 'code',
      manifest: {
        language: 'javascript',
        entrypoint: 'index.js',
        sourceCode: 'console.log("test");',
        configSchema: {
          type: 'object',
          properties: {
            apiToken: { type: 'string', envVar: 'TEST_API_TOKEN' },
            apiKey: { type: 'string', envVar: 'TEST_API_KEY' },
          },
        },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    // Set env vars for test
    process.env.TEST_API_TOKEN = 'test-token-value';
    process.env.TEST_API_KEY = 'test-key-value';

    try {
      const execution = await executor.execute(credentialTool, {})
      expect(execution.status).toBe('completed')
    } finally {
      delete process.env.TEST_API_TOKEN;
      delete process.env.TEST_API_KEY;
    }
  })
  it('should use provided credential overrides over env vars', async () => {
    const credentialTool: Tool = {
      id: 'tool-cred-2',
      name: 'Credential Tool 2',
      description: 'Tool with credentialSource',
      type: 'code',
      manifest: {
        language: 'javascript',
        entrypoint: 'index.js',
        sourceCode: 'console.log("test");',
        configSchema: {
          type: 'object',
          properties: {
            apiToken: { type: 'string', envVar: 'OVERRIDE_TEST_TOKEN' },
          },
        },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    process.env.OVERRIDE_TEST_TOKEN = 'env-value';

    try {
      const execution = await executor.executeOrRequestCredentials(credentialTool, {}, { apiToken: 'override-value' })
      expect('status' in execution && execution.status).toBe('completed')
    } finally {
      delete process.env.OVERRIDE_TEST_TOKEN;
    }
  })
  it('should enforce confirmBeforeSend — fails without dryRun or confirmation', async () => {
    const confirmingTool: Tool = {
      id: 'tool-confirm-1',
      name: 'Delete Resource',
      description: 'Delete a resource',
      type: 'code',
      manifest: {
        language: 'javascript',
        entrypoint: 'index.js',
        sourceCode: 'console.log("delete");',
      },
      confirmBeforeSend: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await expect(executor.execute(confirmingTool, { action: 'delete' }))
      .rejects.toThrow(/requires explicit confirmation/);
  });
  it('should allow confirmBeforeSend when dryRun is explicit', async () => {
    const confirmingTool: Tool = {
      id: 'tool-confirm-2',
      name: 'Delete Resource Dry',
      description: 'Delete a resource with dryRun',
      type: 'code',
      manifest: {
        language: 'javascript',
        entrypoint: 'index.js',
        sourceCode: 'console.log("delete");',
      },
      confirmBeforeSend: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const execution = await executor.execute(confirmingTool, { action: 'delete', dryRun: true });
    expect(execution.status).toBe('completed');
  });
  it('should allow confirmBeforeSend when confirmation is explicit', async () => {
    const confirmingTool: Tool = {
      id: 'tool-confirm-3',
      name: 'Delete Resource Confirm',
      description: 'Delete a resource with confirmation',
      type: 'code',
      manifest: {
        language: 'javascript',
        entrypoint: 'index.js',
        sourceCode: 'console.log("delete");',
      },
      confirmBeforeSend: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const execution = await executor.execute(confirmingTool, { action: 'delete', confirmation: true });
    expect(execution.status).toBe('completed');
  });
});
