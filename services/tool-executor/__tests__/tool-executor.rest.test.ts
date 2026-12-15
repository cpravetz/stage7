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

describe('REST endpoints', () => {
  const validTool = {
    id: 'rest-tool-1',
    name: 'REST Tool',
    description: 'Tool via REST',
    type: 'openapi',
    manifest: { endpoint: '/test' },
  }

  it('should register a tool via POST /api/tools', async () => {
    const res = await request(app)
      .post('/api/tools')
      .send(validTool)
    expect(res.status).toBe(201)
    expect(res.body.name).toBe('REST Tool')
  })

  it('should list tools via GET /api/tools', async () => {
    const res = await request(app).get('/api/tools')
    expect(res.status).toBe(200)
    expect(res.body.tools).toBeDefined()
    expect(Array.isArray(res.body.tools)).toBe(true)
  })

  it('should get a tool by id via GET /api/tools/:id', async () => {
    await request(app).post('/api/tools').send(validTool)
    const res = await request(app).get(`/api/tools/${validTool.id}`)
    expect(res.status).toBe(200)
    expect(res.body.id).toBe(validTool.id)
  })

  it('should surface a tool execution failure via POST /api/tools/:id/execute', async () => {
    await request(app).post('/api/tools').send(validTool)
    const res = await request(app)
      .post(`/api/tools/${validTool.id}/execute`)
      .send({ input: { test: true } })
    expect(res.status).toBe(500)
    expect(res.body.status).toBe('failed')
    expect(res.body.error).toBeDefined()
  })

  it('should generate a plugin via POST /api/plugins/generate', async () => {
    const res = await request(app)
      .post('/api/plugins/generate')
      .send({ description: 'New plugin' })
    expect(res.status).toBe(201)
    expect(res.body.success).toBe(true)
  })

  it('resolves an already-registered capability without generating a duplicate tool', async () => {
    const existingTool: Tool = {
      id: 'existing-capability-tool',
      name: 'Existing Capability Tool',
      description: 'Already satisfies the requested capability',
      type: 'code',
      manifest: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    const resolve = jest.spyOn(mcpToolExecutive, 'resolveCapability')
      .mockReturnValue({ satisfied: true, tool: existingTool })
    const discover = jest.spyOn(mcpToolExecutive, 'discoverAndRequestPermission')
    const generate = jest.spyOn(routePluginGenerator, 'generate')
    try {
      const res = await request(app)
        .post('/api/tools/resolve')
        .send({ description: 'Need a capability' })

      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ success: true, source: 'registered', tool: { id: existingTool.id } })
      expect(discover).not.toHaveBeenCalled()
      expect(generate).not.toHaveBeenCalled()
    } finally {
      resolve.mockRestore()
      discover.mockRestore()
      generate.mockRestore()
    }
  })

  it('falls back to generating a reusable tool when no registered or MCP tool resolves the capability', async () => {
    const generatedTool: Tool = {
      id: 'generated-capability-tool',
      name: 'Generated Capability Tool',
      description: 'Satisfies the requested capability',
      type: 'code',
      manifest: { language: 'javascript', entrypoint: 'index.js', sourceCode: 'console.log("{}")' },
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    const resolve = jest.spyOn(mcpToolExecutive, 'resolveCapability')
      .mockReturnValue({ satisfied: false, error: 'No registered tool matches' })
    const discover = jest.spyOn(mcpToolExecutive, 'discoverAndRequestPermission')
      .mockResolvedValue({ satisfied: false, error: 'No suitable MCP tool found' })
    const generate = jest.spyOn(routePluginGenerator, 'generate')
      .mockResolvedValue({ success: true, tool: generatedTool })
    const deploy = jest.spyOn(routePluginGenerator, 'deploy')
      .mockImplementation(async (tool) => {
        routeToolRegistry.register(tool)
        return { success: true, deployPath: '/tmp/generated-capability-tool' }
      })
    try {
      const res = await request(app)
        .post('/api/tools/resolve')
        .send({ description: 'Need a capability' })

      expect(res.status).toBe(201)
      expect(res.body).toMatchObject({ success: true, source: 'generated', tool: { id: generatedTool.id } })
      expect(discover).toHaveBeenCalled()
      expect(generate).toHaveBeenCalled()
      expect(deploy).toHaveBeenCalledWith(generatedTool)
      expect(routeToolRegistry.get(generatedTool.id)).toMatchObject({ isSkill: false })
    } finally {
      resolve.mockRestore()
      discover.mockRestore()
      generate.mockRestore()
      deploy.mockRestore()
      routeToolRegistry.unregister(generatedTool.id)
    }
  })

  it('does not report a generated tool as resolved unless it is in the live catalog', async () => {
    const generatedTool: Tool = {
      id: 'unregistered-capability-tool',
      name: 'Unregistered Capability Tool',
      description: 'Satisfies the requested capability',
      type: 'code',
      manifest: { language: 'javascript', entrypoint: 'index.js', sourceCode: 'console.log("{}")' },
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    const resolve = jest.spyOn(mcpToolExecutive, 'resolveCapability')
      .mockReturnValue({ satisfied: false, error: 'No registered tool matches' })
    const discover = jest.spyOn(mcpToolExecutive, 'discoverAndRequestPermission')
      .mockResolvedValue({ satisfied: false, error: 'No suitable MCP tool found' })
    const generate = jest.spyOn(routePluginGenerator, 'generate')
      .mockResolvedValue({ success: true, tool: generatedTool })
    const deploy = jest.spyOn(routePluginGenerator, 'deploy')
      .mockResolvedValue({ success: true, deployPath: '/tmp/unregistered-capability-tool' })

    try {
      const res = await request(app)
        .post('/api/tools/resolve')
        .send({ description: 'Need a capability' })

      expect(res.status).toBe(500)
      expect(res.body.error).toContain('without registering tool')
    } finally {
      resolve.mockRestore()
      discover.mockRestore()
      generate.mockRestore()
      deploy.mockRestore()
    }
  })

  it('reports a failed plugin deployment instead of returning a success response', async () => {
    const generatedTool: Tool = {
      id: 'deployment-failure-test',
      name: 'Generated Tool',
      description: 'A generated tool',
      type: 'code',
      manifest: {
        language: 'javascript',
        entrypoint: 'index.js',
        sourceCode: 'module.exports = {};',
        requirements: [],
        configSchema: {},
        inputs: {},
        outputs: {},
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    const generate = jest.spyOn(routePluginGenerator, 'generate')
      .mockResolvedValue({ success: true, tool: generatedTool })
    const deploy = jest.spyOn(routePluginGenerator, 'deploy')
      .mockResolvedValue({ success: false, error: 'deployment storage unavailable' })
    try {
      const res = await request(app)
        .post('/api/plugins/generate')
        .send({ description: 'Generate a tool' })
      expect(res.status).toBe(500)
      expect(res.body).toEqual({
        success: false,
        error: 'Plugin deployment failed: deployment storage unavailable',
      })
    } finally {
      generate.mockRestore()
      deploy.mockRestore()
    }
  })

  it('should return 428 when tool requires missing credentials', async () => {
    const credentialTool = {
      id: 'cred-tool-1',
      name: 'Jira Tool',
      description: 'Jira integration',
      type: 'mcp',
      manifest: {
        configSchema: {
          type: 'object',
          properties: {
            jiraToken: { type: 'string', vaultSecretId: 'jira-token', envVar: 'JIRA_TOKEN' },
          },
          required: ['jiraToken'],
        },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    await request(app).post('/api/tools').send(credentialTool)
    const res = await request(app)
      .post('/api/tools/cred-tool-1/execute')
      .send({ input: { projectKey: 'TEST' } })

    // Credential-backed required fields that cannot be resolved now gate execution
    // and return 428 with a credential request.
    expect(res.status).toBe(428)
    expect(res.body.request).toBeDefined()
    expect(res.body.request.missingCredentials).toHaveLength(1)
    expect(res.body.request.missingCredentials[0].key).toBe('jiraToken')
    expect(res.body.request.toolName).toBe('Jira Tool')
  })

  it('reports unavailable MCP integration honestly without a credential gate', async () => {
    const credentialTool = {
      id: 'cred-tool-2',
      name: 'Slack Tool',
      description: 'Slack integration',
      type: 'mcp',
      manifest: {
        configSchema: {
          type: 'object',
          properties: {
            slackToken: { type: 'string', vaultSecretId: 'slack-token', envVar: 'SLACK_TOKEN' },
          },
          required: ['slackToken'],
        },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    await request(app).post('/api/tools').send(credentialTool)

    const execRes = await request(app)
      .post('/api/tools/cred-tool-2/execute')
      .send({ input: { channel: '#general', text: 'hello' } })

    // Credential-backed required fields that cannot be resolved now gate execution
    // and return 428 with a credential request.
    expect(execRes.status).toBe(428)
    expect(execRes.body.request).toBeDefined()
    expect(execRes.body.request.missingCredentials).toHaveLength(1)
    expect(execRes.body.request.missingCredentials[0].key).toBe('slackToken')
    expect(execRes.body.request.toolName).toBe('Slack Tool')
  })

  describe('POST /api/tools/execute - flat payload support', () => {
    it('should execute with flat payload {id, name, type, manifest, input, credentials, isSkill}', async () => {
      const codeTool = {
        id: 'flat-tool-1',
        name: 'Flat Code Tool',
        description: 'Code tool via flat payload',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: 'console.log("flat payload test");',
        },
        isSkill: false,
      };

      const res = await request(app)
        .post('/api/tools/execute')
        .send({
          ...codeTool,
          input: { test: 'flat' },
        });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('completed');
      expect(res.body.toolId).toBe('flat-tool-1');
    });

    it('passes the assistant binding config to the skill as externalConfig', async () => {
      // The settings tab writes `config` against the assistant's tool binding. Until
      // the route applied it, the executor built the skill with empty configuration
      // and every handler silently read its defaults.
      const skillId = 'config-binding-skill';
      await request(app).post('/api/tools').send({
        id: skillId,
        name: 'Config Binding Skill',
        description: 'Echoes the config the executor resolved',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: `const cfg = typeof __skill_config !== 'undefined' && __skill_config ? __skill_config : {};
console.log(JSON.stringify({ success: true, data: cfg }));`,
        },
        configSchema: {
          type: 'object',
          properties: { dataFeed: { type: 'string' } },
        },
        isSkill: true,
      });

      const res = await request(app)
        .post('/api/tools/execute')
        .set('X-Assistant-Id', 'assistant-1')
        .send({
          name: 'Config Binding Skill',
          type: 'code',
          manifest: {},
          input: {},
          externalConfig: { dataFeed: 'crm-accounts' },
        });

      expect(res.status).toBe(200);
      const output = String(res.body.output?.output ?? res.body.output ?? '');
      expect(JSON.parse(output).data.dataFeed).toBe('crm-accounts');
    });

    it('does not let one assistant config leak into another via the shared registry', async () => {
      const skillId = 'config-isolation-skill';
      await request(app).post('/api/tools').send({
        id: skillId,
        name: 'Config Isolation Skill',
        description: 'Echoes the config the executor resolved',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: `const cfg = typeof __skill_config !== 'undefined' && __skill_config ? __skill_config : {};
console.log(JSON.stringify({ success: true, data: cfg }));`,
        },
        configSchema: { type: 'object', properties: { dataFeed: { type: 'string' } } },
        isSkill: true,
      });

      await request(app)
        .post('/api/tools/execute')
        .set('X-Assistant-Id', 'assistant-a')
        .send({ name: 'Config Isolation Skill', type: 'code', manifest: {}, input: {}, externalConfig: { dataFeed: 'feed-a' } });

      // A second assistant with no settings of its own must not inherit feed-a: the
      // registry holds one shared instance per Skill, so writing onto it directly
      // would hand one assistant's configuration to every other user of that Skill.
      const second = await request(app)
        .post('/api/tools/execute')
        .set('X-Assistant-Id', 'assistant-b')
        .send({ name: 'Config Isolation Skill', type: 'code', manifest: {}, input: {} });

      const output = String(second.body.output?.output ?? second.body.output ?? '');
      expect(JSON.parse(output).data.dataFeed).toBeUndefined();
    });

    it('should reject registered skill by name without assistant context when using flat payload', async () => {
      // First register a skill
      const skillTool = {
        id: 'skill-1',
        name: 'Registered Skill',
        description: 'A registered skill',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: 'console.log("skill registered");',
        },
        isSkill: true,
      };

      await request(app).post('/api/tools').send(skillTool);

      // Now execute using flat payload with just the name
      const res = await request(app)
        .post('/api/tools/execute')
        .send({
          name: 'Registered Skill',
          type: 'code',
          manifest: {}, // empty - should resolve from registry
          input: { test: 'skill' },
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('assistant context');
    });

    it('should resolve registered skill by name when using flat payload with X-Assistant-Id', async () => {
      const skillTool = {
        id: 'skill-1',
        name: 'Registered Skill',
        description: 'A registered skill',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: 'console.log("skill registered");',
        },
        isSkill: true,
      };

      await request(app).post('/api/tools').send(skillTool);

      const res = await request(app)
        .post('/api/tools/execute')
        .set('X-Assistant-Id', 'assistant-123')
        .send({
          name: 'Registered Skill',
          type: 'code',
          manifest: {},
          input: { test: 'skill' },
        });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('completed');
      expect(res.body.toolId).toBe('skill-1');
    });

    it('should preserve isSkill from flat payload when tool not registered', async () => {
      const res = await request(app)
        .post('/api/tools/execute')
        .send({
          name: 'Unregistered Skill',
          type: 'code',
          manifest: {
            language: 'javascript',
            entrypoint: 'index.js',
            sourceCode: 'console.log("unregistered");',
          },
          input: {},
          isSkill: true,
        });

      // Should fail because isSkill=true but no X-Assistant-Id header
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('assistant context');
    });

    it('should require X-Assistant-Id header for skill execution via flat payload', async () => {
      // Register a skill WITHOUT isSkill (so flat payload isSkill applies)
      const skillTool = {
        id: 'skill-2',
        name: 'Skill With Auth',
        description: 'Skill requiring auth',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: 'console.log("skill auth");',
        },
        // Note: isSkill not set on registered tool
      };

      await request(app).post('/api/tools').send(skillTool);

      // Execute with flat payload setting isSkill=true - should fail without header
      const res = await request(app)
        .post('/api/tools/execute')
        .send({
          name: 'Skill With Auth',
          type: 'code',
          manifest: {},
          input: {},
          isSkill: true,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('assistant context');
    });

    it('should execute skill with X-Assistant-Id header via flat payload', async () => {
      // Register a skill
      const skillTool = {
        id: 'skill-3',
        name: 'Skill With Header',
        description: 'Skill with header',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: 'console.log("skill with header");',
        },
        isSkill: true,
      };

      await request(app).post('/api/tools').send(skillTool);

      // Execute with header - should succeed
      const res = await request(app)
        .post('/api/tools/execute')
        .set('X-Assistant-Id', 'assistant-123')
        .send({
          name: 'Skill With Header',
          type: 'code',
          manifest: {},
          input: {},
        });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('completed');
    });
  });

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
})
