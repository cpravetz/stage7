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

describe('PluginGenerator', () => {
  const request: PluginGenerationRequest = {
    description: 'Generate a calculator plugin',
    requirements: ['addition', 'subtraction'],
    context: { environment: 'test' },
  }

  it('should generate a plugin successfully', async () => {
    generatedPluginSystemPrompts.length = 0;
    const result = await generator.generate(request)
    expect(result.success).toBe(true)
    expect(result.tool).toBeDefined()
    expect(result.tool?.type).toBe('code')
    expect(result.tool?.description).toContain('Generate a calculator plugin')
    const manifest = result.tool?.manifest
    const sourceCode = manifest && typeof manifest === 'object' && 'sourceCode' in manifest
      ? manifest.sourceCode
      : undefined
    expect(typeof sourceCode).toBe('string')
    if (typeof sourceCode !== 'string') throw new Error('Generated plugin source was missing')
    expect(generatedPluginSystemPrompts).toHaveLength(1)
    expect(generatedPluginSystemPrompts[0]).toContain('configSchema is only for user-provided settings expected to remain consistent across')
    expect(generatedPluginSystemPrompts[0]).toContain('Declare per-execution values in inputs and read them from __tool_input')
    expect(generatedPluginSystemPrompts[0]).toContain('Do not put run-specific values in configSchema')
    expect(generatedPluginSystemPrompts[0]).toContain('__skill_config["propertyName"]')
    expect(generatedPluginSystemPrompts[0]).toContain('Never read configuration, credentials, or secrets from process.env, os.environ')
    expect(generatedPluginSystemPrompts[0]).toContain('For a secret that is intentionally persistent across runs')
    expect(generatedPluginSystemPrompts[0]).toContain('secrets through inline credential source declarations on configSchema properties')
    expect(manifest).toMatchObject({
      validation: { method: 'isolated-contract-tests', passed: true, testCount: 1 },
      testContract: { cases: [{ name: 'adds two integers', expectedOutput: { sum: 42 } }] },
    })
    const execution = await new CodeExecutor().execute({
      language: 'python',
      code: sourceCode,
      input: { left: 19, right: 23 },
    })
    expect(execution.success).toBe(true)
    expect(JSON.parse(execution.output || 'null')).toEqual({ sum: 42 })
  })

  it('runs isolated JavaScript and Python with no network or inherited secrets', async () => {
    const previousSecret = process.env.STAGE7_PLUGIN_TEST_SECRET
    process.env.STAGE7_PLUGIN_TEST_SECRET = 'must-not-leak'
    try {
      const js = await new CodeExecutor().execute({
        language: 'javascript',
        isolated: true,
        timeoutMs: 5_000,
        code: `fetch('http://1.1.1.1:80', { signal: AbortSignal.timeout(1000) })
  .then(() => console.log(JSON.stringify({ blocked: false, secret: process.env.STAGE7_PLUGIN_TEST_SECRET || null })))
  .catch(() => console.log(JSON.stringify({ blocked: true, secret: process.env.STAGE7_PLUGIN_TEST_SECRET || null })));`,
      })
      expect(js.success).toBe(true)
      expect(JSON.parse(js.output || 'null')).toEqual({ blocked: true, secret: null })

      const python = await new CodeExecutor().execute({
        language: 'python',
        isolated: true,
        timeoutMs: 5_000,
        code: `import json, os, urllib.request
try:
    urllib.request.urlopen('http://1.1.1.1:80', timeout=1)
    blocked = False
except Exception:
    blocked = True
print(json.dumps({"blocked": blocked, "secret": os.environ.get("STAGE7_PLUGIN_TEST_SECRET")}))`,
      })
      expect(python.success).toBe(true)
      expect(JSON.parse(python.output || 'null')).toEqual({ blocked: true, secret: null })
    } finally {
      if (previousSecret === undefined) delete process.env.STAGE7_PLUGIN_TEST_SECRET
      else process.env.STAGE7_PLUGIN_TEST_SECRET = previousSecret
    }
  })

  it('fails closed when the isolation runtime is unavailable', async () => {
    const originalExists = fs.existsSync
    const exists = jest.spyOn(fs, 'existsSync').mockImplementation((path) =>
      path === '/usr/bin/bwrap' ? false : originalExists(path))
    try {
      for (const language of ['javascript', 'python'] as const) {
        const result = await new CodeExecutor().execute({
          language,
          isolated: true,
          code: language === 'python' ? 'print("unsafe fallback")' : 'console.log("unsafe fallback")',
        })
        expect(result.success).toBe(false)
        expect(result.error).toContain('refusing to run')
      }
    } finally {
      exists.mockRestore()
    }
  })

  it('does not retry outside isolation after a namespace failure', async () => {
    const executor = new CodeExecutor()
    const prototype = Object.getPrototypeOf(executor) as {
      executeJavaScript: () => Promise<{ success: boolean; error: string }>
      executePython: () => Promise<{ success: boolean; error: string }>
    }
    for (const [language, method] of [['javascript', 'executeJavaScript'], ['python', 'executePython']] as const) {
      const run = jest.spyOn(prototype, method).mockResolvedValue({
        success: false, error: 'bwrap: Creating new namespace failed: Operation not permitted',
      })
      try {
        const result = await executor.execute({ language, isolated: true, code: '' })
        expect(result.success).toBe(false)
        expect(run).toHaveBeenCalledTimes(1)
      } finally {
        run.mockRestore()
      }
    }
  })

  it('does not allow test credentials to bypass isolated execution restrictions', async () => {
    const credentials = { token: 'dummy-token' }
    const result = await new CodeExecutor().execute({
      language: 'python',
      isolated: true,
      testCredentials: credentials,
      executorCallback: async () => ({}),
      code: 'print("unsafe")',
    }, credentials)
    expect(result.success).toBe(false)
    expect(result.error).toContain('cannot receive callbacks')
  })

  it('exposes dummy acceptance credentials to JavaScript credential helpers', async () => {
    const credentials = { token: 'dummy-token' }
    const result = await new CodeExecutor().execute({
      language: 'javascript',
      isolated: true,
      testCredentials: credentials,
      code: 'console.log(JSON.stringify({ found: __getCredential("token") === "dummy-token" }))',
    }, credentials)
    expect(result.success).toBe(true)
    expect(JSON.parse(result.output || 'null')).toEqual({ found: true })
  })

  it('satisfies HTTP integration cases through local fixtures in both languages', async () => {
    const httpMocks = [{
      method: 'POST' as const,
      urlPattern: 'https://api.example.test/messages/*',
      expectedRequestBody: 'to=%2B15551212&body=hello',
      responseStatus: 201,
      responseHeaders: { 'Content-Type': 'application/json' },
      responseBody: { id: 'message-123', status: 'queued' },
    }]
    const javascript = await new CodeExecutor().execute({
      language: 'javascript',
      isolated: true,
      httpMocks,
      timeoutMs: 5_000,
      code: `fetch('https://api.example.test/messages/send', {
  method: 'POST',
  body: 'to=%2B15551212&body=hello'
}).then(async (response) => {
  const result = await response.json();
  console.log(JSON.stringify({ id: result.id, status: result.status }));
});`,
    })
    expect(javascript.success).toBe(true)
    expect(JSON.parse(javascript.output || 'null')).toEqual({ id: 'message-123', status: 'queued' })

    const python = await new CodeExecutor().execute({
      language: 'python',
      isolated: true,
      httpMocks,
      timeoutMs: 5_000,
      code: `import json
import urllib.request
request = urllib.request.Request(
    'https://api.example.test/messages/send',
    data=b'to=%2B15551212&body=hello',
    method='POST',
)
with urllib.request.urlopen(request) as response:
    result = json.loads(response.read().decode())
print(json.dumps({"id": result["id"], "status": result["status"]}))`,
    })
    expect(python.success).toBe(true)
    expect(JSON.parse(python.output || 'null')).toEqual({ id: 'message-123', status: 'queued' })
  })

  it('handles optional request bodies and JSON values in Python fixtures and inputs', async () => {
    const result = await new CodeExecutor().execute({
      language: 'python',
      isolated: true,
      input: { enabled: true, extra: null },
      httpMocks: [{
        method: 'POST',
        urlPattern: 'https://api.example.test/messages',
        responseStatus: 200,
        responseBody: { accepted: true, error: null },
      }],
      timeoutMs: 5_000,
      code: `import json
import urllib.request
request = urllib.request.Request('https://api.example.test/messages', data=b'test', method='POST')
with urllib.request.urlopen(request) as response:
    result = json.loads(response.read().decode())
print(json.dumps({"input": __tool_input, "response": result}))`,
    })
    expect(result.success).toBe(true)
    expect(JSON.parse(result.output || 'null')).toEqual({
      input: { enabled: true, extra: null },
      response: { accepted: true, error: null },
    })
  })

  it('repairs generated code that does not satisfy its independent contract', async () => {
    const originalSourceCode = generatedSourceCode
    const originalRepairedSourceCode = repairedSourceCode
    generatedSourceCode = 'print(json.dumps({ sum: 0 }))'
    repairedSourceCode = originalSourceCode
    try {
      const result = await generator.generate(request)
      expect(result.success).toBe(true)
      expect(result.tool?.manifest.validation).toMatchObject({
        method: 'isolated-contract-tests',
        passed: true,
        testCount: 1,
      })
    } finally {
      generatedSourceCode = originalSourceCode
      repairedSourceCode = originalRepairedSourceCode
    }
  })

  it('rejects generated plugins that depend on process environment variables and repairs them', async () => {
    const originalSourceCode = generatedSourceCode;
    const originalRepairedSourceCode = repairedSourceCode;
    generatedSourceCode = `import json, os
print(json.dumps({"sum": os.environ.get("PROVIDER_API_KEY", "")}))`;
    repairedSourceCode = originalSourceCode;
    try {
      const result = await generator.generate(request);
      expect(result.success).toBe(true);
      expect(result.tool?.manifest.sourceCode).toBe(originalSourceCode);
      expect(result.tool?.manifest.validation).toMatchObject({
        method: 'isolated-contract-tests',
        passed: true,
      });
    } finally {
      generatedSourceCode = originalSourceCode;
      repairedSourceCode = originalRepairedSourceCode;
    }
  })

  it('reports schema-invalid Brain output as a quality complaint', async () => {
    const previousFetch = global.fetch;
    const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const mockResponse = (body: Record<string, unknown>): Response => ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as Response);
    global.fetch = jest.fn(async (url: string | URL, init?: RequestInit) => {
      const urlString = String(url);
      const body = typeof init?.body === 'string'
        ? JSON.parse(init.body) as Record<string, unknown>
        : undefined;
      requests.push({ url: urlString, body });

      if (urlString.endsWith('/api/brain/complete')) {
        const promptBody = body;
        if (promptBody?.systemPrompt && String(promptBody.systemPrompt).includes('Create small, deterministic input/output tests')) {
          return mockResponse({
            requestId: 'brain_valid_test_contract',
            content: JSON.stringify({
              description: 'Verify integer addition.',
              cases: [{ name: 'adds integers', input: { left: 1, right: 2 }, expectedOutput: { sum: 3 } }],
            }),
          });
        }
        return mockResponse({
          requestId: 'brain_invalid_plugin_response',
          content: JSON.stringify({
            id: 'invalid-plugin',
            name: 'Invalid plugin',
            description: 'Missing config schema',
            type: 'code',
            language: 'javascript',
            entrypoint: 'index.js',
            sourceCode: 'console.log(JSON.stringify({ ok: true }));',
            requirements: [],
            inputs: {},
            outputs: {},
          }),
        });
      }
      if (urlString.endsWith('/api/brain/complaint')) {
        return mockResponse({ recorded: true });
      }
      return mockResponse({ objects: [], projects: [], items: [] });
    }) as typeof fetch;

    try {
      const result = await generator.generate({
        ...request,
        context: { ...request.context, missionId: 'mission-plugin-validation' },
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('configSchema');
      const completionRequests = requests.filter(({ url }) => url.endsWith('/api/brain/complete'));
      expect(completionRequests).toHaveLength(3);
      expect(completionRequests[0]?.body?.systemPrompt)
        .toContain('Create small, deterministic input/output tests');
      expect(completionRequests[2]?.body?.prompt)
        .toContain('could not be used as the plugin JSON object');
      expect(String(completionRequests[2]?.body?.prompt)).toMatch(/configSchema/i);
      expect(String(completionRequests[2]?.body?.prompt)).toMatch(/required|expected/i);
      expect(completionRequests[1]?.body?.systemPrompt)
        .toContain('senior engineer generating production-ready plugins');
      expect(requests.find(({ url }) => url.endsWith('/api/brain/complete'))?.body?.missionId)
        .toBe('mission-plugin-validation');
      expect(requests.find(({ url }) => url.endsWith('/api/brain/complaint'))?.body).toEqual({
        requestId: 'brain_invalid_plugin_response',
        reason: expect.stringContaining('configSchema'),
        missionId: 'mission-plugin-validation',
      });
    } finally {
      global.fetch = previousFetch;
    }
  })

  it('rejects plugin IDs and entrypoints that could escape the deployment directory', async () => {
    const base: Tool = {
      id: '../outside',
      name: 'Unsafe plugin',
      description: 'Invalid generated plugin',
      type: 'code',
      manifest: {
        language: 'javascript',
        entrypoint: 'index.js',
        sourceCode: 'module.exports = {};',
        requirements: [],
        configSchema: {},
        inputs: {},
        outputs: {},
        testContract: {
          description: 'Verify generated output.',
          cases: [{ name: 'produces JSON', input: {}, expectedOutput: { ok: true } }],
        },
        validation: {
          method: 'isolated-contract-tests',
          passed: true,
          testCount: 1,
          testNames: ['produces JSON'],
          passedAt: new Date().toISOString(),
        },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    const unsafeId = await generator.deploy(base)
    expect(unsafeId.success).toBe(false)
    expect(unsafeId.error).toContain('safe plugin identifier')

    const unsafeEntrypoint = await generator.deploy({
      ...base,
      id: 'safe-plugin',
      manifest: { ...base.manifest, entrypoint: '../outside.js' },
    })
    expect(unsafeEntrypoint.success).toBe(false)
    expect(unsafeEntrypoint.error).toContain('entrypoint')

    const invalidSyntax = await generator.deploy({
      ...base,
      id: 'syntax-invalid-plugin',
      manifest: { ...base.manifest, sourceCode: 'const = ;' },
    })
    expect(invalidSyntax.success).toBe(false)
    expect(invalidSyntax.error).toContain('javascript syntax validation')
  })

  it('refuses to deploy generated plugins without passing isolated contract evidence', async () => {
    const result = await generator.deploy({
      id: 'untested-plugin',
      name: 'Untested Plugin',
      description: 'A generated plugin without validation evidence',
      type: 'code',
      manifest: {
        language: 'javascript',
        entrypoint: 'index.js',
        sourceCode: 'console.log(JSON.stringify({ ok: true }));',
        requirements: [],
        configSchema: {},
        inputs: {},
        outputs: {},
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    expect(result.success).toBe(false)
    expect(result.error).toContain('must pass isolated contract tests')
  })
})
