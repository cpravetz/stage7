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

describe('REST endpoints (part 2)', () => {
  const validTool = {
    id: 'rest-tool-1',
    name: 'REST Tool',
    description: 'Tool via REST',
    type: 'openapi',
    manifest: { endpoint: '/test' },
  }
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
});
