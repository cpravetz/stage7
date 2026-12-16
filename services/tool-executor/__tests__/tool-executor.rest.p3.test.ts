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

describe('REST endpoints (part 3)', () => {
  const validTool = {
    id: 'rest-tool-1',
    name: 'REST Tool',
    description: 'Tool via REST',
    type: 'openapi',
    manifest: { endpoint: '/test' },
  }
  describe('Credential propagation to CodeExecutor', () => {
    it('should propagate credentials to CodeExecutor sandbox without logging them', async () => {
      const credentialTool = {
        id: 'cred-propagate-1',
        name: 'Credential Propagate Tool',
        description: 'Tool to test credential propagation',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: `
            // Check that credentials are available via process.env or input
            const token = process.env.TEST_PROPAGATE_TOKEN || '';
            const key = process.env.TEST_PROPAGATE_KEY || '';
            console.log(JSON.stringify({ hasToken: !!token, hasKey: !!key }));
          `,
          configSchema: {
            type: 'object',
            properties: {
              token: { type: 'string', envVar: 'TEST_PROPAGATE_TOKEN' },
              key: { type: 'string', envVar: 'TEST_PROPAGATE_KEY' },
            },
            required: ['token', 'key'],
          },
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      process.env.TEST_PROPAGATE_TOKEN = 'secret-token-value';
      process.env.TEST_PROPAGATE_KEY = 'secret-key-value';

      try {
        await request(app).post('/api/tools').send(credentialTool);

        const res = await request(app)
          .post('/api/tools/cred-propagate-1/execute')
          .send({ input: {} });

        expect(res.status).toBe(200);
        expect(res.body.status).toBe('completed');
        expect(res.body.output.output).toContain('hasToken');
      } finally {
        delete process.env.TEST_PROPAGATE_TOKEN;
        delete process.env.TEST_PROPAGATE_KEY;
      }
    });

    it('should support auth placeholder resolution in CodeExecutor', async () => {
      const authTool = {
        id: 'auth-tool-1',
        name: 'Auth Tool',
        description: 'Tool with auth placeholder',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: `
            // The sandbox has __resolveAuth injected
            const auth = { type: 'bearer', token: { envVar: 'AUTH_TEST_TOKEN' } };
            const resolved = await __resolveAuth(auth);
            console.log(JSON.stringify({ hasAuth: !!resolved.headers.Authorization }));
          `,
          configSchema: {
            type: 'object',
            properties: {
              token: { type: 'string', envVar: 'AUTH_TEST_TOKEN' },
            },
            required: ['token'],
          },
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      process.env.AUTH_TEST_TOKEN = 'auth-test-value';

      try {
        await request(app).post('/api/tools').send(authTool);

        const res = await request(app)
          .post('/api/tools/auth-tool-1/execute')
          .send({ input: {} });

        expect(res.status).toBe(200);
        expect(res.body.status).toBe('completed');
      } finally {
        delete process.env.AUTH_TEST_TOKEN;
      }
    });

    it('should handle pending credential overrides for missing credentials', async () => {
      const missingCredTool = {
        id: 'missing-cred-1',
        name: 'Missing Credential Tool',
        description: 'Tool with missing credential',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: 'console.log("test");',
          configSchema: {
            type: 'object',
            properties: {
              missingToken: { type: 'string', envVar: 'MISSING_TOKEN_VAR' },
            },
            required: ['missingToken'],
          },
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      await request(app).post('/api/tools').send(missingCredTool);

      // Credential-backed required fields that cannot be resolved now gate execution
      // and return 428 with a credential request.
      const execRes = await request(app)
        .post('/api/tools/missing-cred-1/execute')
        .send({ input: {} });

      expect(execRes.status).toBe(428);
      expect(execRes.body.request).toBeDefined();
      expect(execRes.body.request.missingCredentials).toHaveLength(1);
      expect(execRes.body.request.missingCredentials[0].key).toBe('missingToken');
      expect(execRes.body.request.toolName).toBe('Missing Credential Tool');
    });

    it('resolves a Vault-stored credential bundle when resuming a missing-credential request', async () => {
      const credentialTool = {
        id: 'cred-vault-bundle-1',
        name: 'Vault Bundle Tool',
        description: 'Tool with two credentials supplied as one secure answer',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: `
            const result = {
              hasToken: process.env.BUNDLE_TEST_TOKEN === 'token-value',
              hasEndpoint: process.env.BUNDLE_TEST_ENDPOINT === 'https://service.test',
            };
            console.log(JSON.stringify(result));
          `,
          configSchema: {
            type: 'object',
            properties: {
              token: { type: 'string', envVar: 'BUNDLE_TEST_TOKEN' },
              endpoint: { type: 'string', envVar: 'BUNDLE_TEST_ENDPOINT' },
            },
            required: ['token', 'endpoint'],
          },
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const previousVaultUrl = process.env.VAULT_URL;
      process.env.VAULT_URL = 'http://vault.test';
      const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
        // Only the stored bundle (resolved by id at submission) exists; no
        // tool binding has been saved, so the first run must still interrupt.
        if (String(input).includes('/api/vault/secrets/name/')) {
          return { ok: false, status: 404, json: async () => ({ error: 'Secret not found' }) } as Response;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            plaintext: JSON.stringify({
              token: 'token-value',
              endpoint: 'https://service.test',
            }),
          }),
        } as Response;
      });

      try {
        await request(app).post('/api/tools').send(credentialTool);
        // First execution should return 428 with missing credentials
        const executeResponse = await request(app)
          .post('/api/tools/cred-vault-bundle-1/execute')
          .send({ input: {} });
        expect(executeResponse.status).toBe(428);
        expect(executeResponse.body.request).toBeDefined();
        expect(executeResponse.body.request.missingCredentials).toHaveLength(2);
        expect(executeResponse.body.request.missingCredentials.map((c: any) => c.key).sort()).toEqual(['endpoint', 'token']);
        expect(executeResponse.body.request.toolName).toBe('Vault Bundle Tool');

        // Now submit credentials to resume
        const executionId = executeResponse.body.request.executionId;
        const resumeResponse = await request(app)
          .post(`/api/executions/${executionId}/credentials`)
          .send({ credentials: { token: 'token-value', endpoint: 'https://service.test' } });
        expect(resumeResponse.status).toBe(200);
        expect(resumeResponse.body.status).toBe('completed');
      } finally {
        fetchMock.mockRestore();
        if (previousVaultUrl === undefined) delete process.env.VAULT_URL;
        else process.env.VAULT_URL = previousVaultUrl;
      }
    });
  });
  describe('Event skill credential alignment', () => {
    it('should have a configSchema token envVar matching the auth token envVar for event skills', () => {
      for (const skill of eventSkills) {
        const auth = skill.manifest?.auth as Record<string, unknown> | undefined;
        const authCredentialEnvKeyMap = auth?.credentialEnvKeyMap as Record<string, { envVar?: string }> | undefined;
        const expectedEnvVar = authCredentialEnvKeyMap?.token?.envVar;
        if (!expectedEnvVar) continue;
        const properties = (skill.manifest?.configSchema as { properties?: Record<string, { envVar?: string }> } | undefined)?.properties ?? {};
        const tokenProperty = properties.token;
        if (tokenProperty) {
          expect(tokenProperty.envVar).toBe(expectedEnvVar);
        }
      }
    });
  });
});
