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
});
