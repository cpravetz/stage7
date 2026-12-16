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

describe('ToolExecutor (part 3)', () => {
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
  it('should execute successfully when required config and endpoint are provided', async () => {
    const externalTool: Tool = {
      id: 'tool-external-2',
      name: 'External API Tool 2',
      description: 'Calls external API',
      type: 'code',
      manifest: {
        language: 'javascript',
        entrypoint: 'index.js',
        sourceCode: 'console.log("test");',
        system: 'test-system',
        action: 'test-action',
        configSchema: {
          type: 'object',
          properties: {
            apiKey: { type: 'string' },
          },
          required: ['apiKey'],
        },
      },
      configSchema: {
        type: 'object',
        properties: {
          apiKey: { type: 'string' },
        },
        required: ['apiKey'],
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const execution = await executor.execute(externalTool, {
      apiKey: 'my-key',
      baseUrl: 'https://api.example.com',
      action: 'test',
    });
    expect(execution.status).toBe('completed');
  });
  it('should route reasoning tools through ReasoningExecutor', async () => {
    const reasoningTool: Tool = {
      id: 'tool-reasoning-1',
      name: 'Analyze Pattern',
      description: 'Analyze a pattern',
      type: 'reasoning',
      manifest: {},
      reasoningConfig: {
        systemPrompt: 'You are a reasoning tool.',
        optimizeFor: 'accuracy',
        outputFormat: 'json',
      },
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      outputSchema: { type: 'object', properties: { summary: { type: 'string' } } },
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const execution = await executor.execute(reasoningTool, {
      query: 'test pattern',
      routingSessionId: 'assessment-review-1',
    });
    expect(execution.status).toBe('completed');
    expect(execution.toolId).toBe(reasoningTool.id);
    const fetchMock = global.fetch as jest.Mock;
    const request = fetchMock.mock.calls.at(-1)?.[1] as RequestInit | undefined;
    const body = JSON.parse(String(request?.body)) as {
      prompt: string;
      options: { optimizeFor?: string; routingSessionId?: string };
    };
    expect(body.options).toMatchObject({
      optimizeFor: 'accuracy',
      routingSessionId: 'assessment-review-1',
    });
    expect(body.prompt).not.toContain('assessment-review-1');
  });
  it('should throw ConfirmationRequiredError directly for re-thrown confirmations', async () => {
    const confirmingTool: Tool = {
      id: 'tool-confirm-throw',
      name: 'Confirm Tool',
      description: 'Tool requiring confirmation',
      type: 'code',
      manifest: {
        language: 'javascript',
        entrypoint: 'index.js',
        sourceCode: 'console.log("ok");',
      },
      confirmBeforeSend: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await expect(executor.executeOrRequestCredentials(confirmingTool, { action: 'delete' }))
      .rejects.toThrow(ConfirmationRequiredError);
  });
});
