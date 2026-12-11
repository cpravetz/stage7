import { createExternalActionSkill, createCodeSkill, createDeclarativeCodeSkill } from '../src/data/skills/code-skill-factory'
import { readOnlyAnalyzer, gatedMutator, scheduledWorker, eventWorker } from '../src/adk/presets'

describe('createCodeSkill', () => {
  it('creates a code skill with minimal manifest', () => {
    const skill = createCodeSkill({
      id: 'test-1',
      name: 'Test Skill',
      description: 'A test skill',
      manifest: {
        sourceCode: 'console.log("hello")',
      },
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
    })

    expect(skill.id).toBe('test-1')
    expect(skill.type).toBe('code')
    expect(skill.manifest.language).toBe('javascript')
    expect(skill.manifest.entrypoint).toBe('index.js')
    expect(skill.manifest.sourceCode).toBe('console.log("hello")')
  })

  it('preserves custom language and entrypoint', () => {
    const skill = createCodeSkill({
      id: 'test-2',
      name: 'Test Skill',
      description: 'A test skill',
      manifest: {
        language: 'typescript',
        entrypoint: 'main.ts',
        sourceCode: 'console.log("hello")',
      },
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
    })

    expect(skill.manifest.language).toBe('typescript')
    expect(skill.manifest.entrypoint).toBe('main.ts')
  })

  it('includes configSchema with credential sources declared inline on properties', () => {
    const skill = createCodeSkill({
      id: 'test-3',
      name: 'Test Skill',
      description: 'A test skill',
      manifest: {
        sourceCode: 'console.log("hello")',
        configSchema: { type: 'object', properties: { apiKey: { type: 'string', envVar: 'MY_API_KEY' } } },
      },
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
    })

    expect(skill.manifest.configSchema).toEqual({ type: 'object', properties: { apiKey: { type: 'string', envVar: 'MY_API_KEY' } } })
    expect(skill.manifest.credentialSource).toBeUndefined()
  })

  it('copies extra manifest properties', () => {
    const skill = createCodeSkill({
      id: 'test-4',
      name: 'Test Skill',
      description: 'A test skill',
      manifest: {
        sourceCode: 'console.log("hello")',
        customField: 'custom-value',
        anotherField: 123,
      },
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
    })

    expect(skill.manifest.customField).toBe('custom-value')
    expect(skill.manifest.anotherField).toBe(123)
  })
})

describe('createExternalActionSkill', () => {
  const baseOptions = {
    id: 'ext-1',
    name: 'External Action',
    description: 'Calls an external API',
    system: 'test-system',
    action: 'test-action',
  }

  it('resolves endpoint from url, then config, then input.endpointUrl', () => {
    const skill = createExternalActionSkill({
      ...baseOptions,
      endpoint: { url: 'https://api.example.com/endpoint', method: 'POST' },
    })

    expect(skill.manifest.endpoint).toEqual({
      url: 'https://api.example.com/endpoint',
      path: undefined,
      method: 'POST',
    })
    expect(skill.manifest.endpointConfigKey).toBeUndefined()
    const source = skill.manifest.sourceCode as string
    expect(source).toContain('const endpoint = "https://api.example.com/endpoint"')
    expect(source).toContain('const endpointConfigKey = null')
  })

  it('reads endpoint.configKey from the Skill configuration, never the environment', () => {
    const skill = createExternalActionSkill({
      ...baseOptions,
      endpoint: { configKey: 'endpointUrl', method: 'POST' },
    })

    expect(skill.manifest.endpointConfigKey).toBe('endpointUrl')
    expect(skill.manifest.endpoint).toBeUndefined()
    const source = skill.manifest.sourceCode as string
    expect(source).toContain('const endpoint = ""')
    expect(source).toContain('const endpointConfigKey = "endpointUrl"')
    expect(source).toContain('__skill_config[endpointConfigKey]')
    // Which upstream a Skill calls is an operator setting, not a deployment
    // fact, so the generated source must not read the process environment.
    expect(source).not.toContain('process.env')
  })

  it('falls back to input.endpointUrl when no fixed endpoint or config key', () => {
    const skill = createExternalActionSkill({
      ...baseOptions,
      endpoint: { method: 'POST' },
    })

    expect(skill.manifest.endpoint).toBeUndefined()
    expect(skill.manifest.endpointConfigKey).toBeUndefined()
    const source = skill.manifest.sourceCode as string
    expect(source).toContain('const endpoint = ""')
    expect(source).toContain('const endpointConfigKey = null')
    expect(source).toContain('input.endpointUrl')
  })

  it('sets dry-run mode when no fixed endpoint', () => {
    const skill = createExternalActionSkill({
      ...baseOptions,
      endpoint: { method: 'POST' },
    })

    const source = skill.manifest.sourceCode as string
    expect(source).toContain('result.success = false')
  })

  it('sets live mode when fixed endpoint provided', () => {
    const skill = createExternalActionSkill({
      ...baseOptions,
      endpoint: { url: 'https://api.example.com/endpoint', method: 'POST' },
    })

    const source = skill.manifest.sourceCode as string
    expect(source).toContain('result.success = res.ok')
  })

  describe('auth credential mapping', () => {
    it('maps bearer token with credentialEnvKeyMap', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        auth: {
          type: 'bearer',
          token: 'secret-token',
          credentialEnvKeyMap: {
            token: { envVar: 'CUSTOM_TOKEN_ENV', configKey: 'tokenConfig', vaultSecretId: 'vault/token' },
          },
        },
      })

      expect(skill.manifest.auth).toEqual({
        type: 'bearer',
        token: '${CUSTOM_TOKEN_ENV}',
      })
      expect((skill.manifest.configSchema as any).properties.token).toMatchObject({
        envVar: 'CUSTOM_TOKEN_ENV', configKey: 'tokenConfig', vaultSecretId: 'vault/token',
      })
    })

    it('maps basic auth with credentialEnvKeyMap', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        auth: {
          type: 'basic',
          username: 'user',
          password: 'pass',
          credentialEnvKeyMap: {
            username: { envVar: 'BASIC_USER', configKey: 'userConfig' },
            password: { envVar: 'BASIC_PASS', vaultSecretId: 'vault/pass' },
          },
        },
      })

      expect(skill.manifest.auth).toEqual({
        type: 'basic',
        username: '${BASIC_USER}',
        password: '${BASIC_PASS}',
      })
      expect((skill.manifest.configSchema as any).properties.username).toMatchObject({
        envVar: 'BASIC_USER', configKey: 'userConfig',
      })
      expect((skill.manifest.configSchema as any).properties.password).toMatchObject({
        envVar: 'BASIC_PASS', vaultSecretId: 'vault/pass',
      })
    })

    it('maps api_key auth with credentialEnvKeyMap', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        auth: {
          type: 'api_key',
          apiKey: 'secret-key',
          header: 'X-Custom-Key',
          credentialEnvKeyMap: {
            apiKey: { envVar: 'API_KEY_ENV', configKey: 'apiKeyConfig', vaultSecretId: 'vault/apikey' },
          },
        },
      })

      expect(skill.manifest.auth).toEqual({
        type: 'api_key',
        header: 'X-Custom-Key',
        value: '${API_KEY_ENV}',
      })
      expect((skill.manifest.configSchema as any).properties.apiKey).toMatchObject({
        envVar: 'API_KEY_ENV', configKey: 'apiKeyConfig', vaultSecretId: 'vault/apikey',
      })
    })

    it('uses default env var names when credentialEnvKeyMap not provided', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        auth: {
          type: 'bearer',
          token: 'secret',
        },
      })

      expect(skill.manifest.auth).toEqual({
        type: 'bearer',
        token: '${AUTH_TOKEN}',
      })
      expect((skill.manifest.configSchema as any).properties.token).toMatchObject({
        envVar: 'AUTH_TOKEN',
      })
    })

    it('prefers credential sources declared inline on configSchema properties', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        auth: {
          type: 'bearer',
          token: 'secret',
          credentialEnvKeyMap: {
            token: { envVar: 'FROM_MAP' },
          },
        },
        configSchema: {
          type: 'object',
          properties: {
            token: { type: 'string', envVar: 'EXPLICIT_ENV', configKey: 'explicitConfig' },
          },
        },
      })

      expect((skill.manifest.configSchema as any).properties.token).toMatchObject({
        envVar: 'EXPLICIT_ENV', configKey: 'explicitConfig',
      })
    })

    it('does not include auth in manifest when type is none', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        auth: { type: 'none' },
      })

      expect(skill.manifest.auth).toBeUndefined()
      expect(skill.manifest.configSchema).toBeUndefined()
    })
  })

  describe('bodyField handling', () => {
    it('uses bodyField when supplied with fallback to input', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        bodyField: 'body',
      })

      expect(skill.manifest.bodyField).toBe('body')
      const source = skill.manifest.sourceCode as string
      expect(source).toContain('const bodySource = input["body"] ?? input;')
      expect(source).toContain("const bodyContent = typeof bodySource === 'string' ? bodySource : JSON.stringify(bodySource);")
    })

    it('uses payload as bodyField with fallback', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        bodyField: 'payload',
      })

      expect(skill.manifest.bodyField).toBe('payload')
      const source = skill.manifest.sourceCode as string
      expect(source).toContain('const bodySource = input["payload"] ?? input;')
      expect(source).toContain("const bodyContent = typeof bodySource === 'string' ? bodySource : JSON.stringify(bodySource);")
    })

    it('uses record as bodyField with fallback', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        bodyField: 'record',
      })

      expect(skill.manifest.bodyField).toBe('record')
      const source = skill.manifest.sourceCode as string
      expect(source).toContain('const bodySource = input["record"] ?? input;')
      expect(source).toContain("const bodyContent = typeof bodySource === 'string' ? bodySource : JSON.stringify(bodySource);")
    })

    it('uses custom bodyField string with fallback', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        bodyField: 'customField',
      })

      expect(skill.manifest.bodyField).toBe('customField')
      const source = skill.manifest.sourceCode as string
      expect(source).toContain('const bodySource = input["customField"] ?? input;')
      expect(source).toContain("const bodyContent = typeof bodySource === 'string' ? bodySource : JSON.stringify(bodySource);")
    })

    it('uses entire input when bodyField not supplied', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      expect(skill.manifest.bodyField).toBeUndefined()
      const source = skill.manifest.sourceCode as string
      expect(source).toContain('const bodyContent = typeof input === "string" ? input : JSON.stringify(input);')
    })

    it('uses undefined body for GET requests', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'GET' },
        bodyField: 'body',
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('const bodySource = input["body"] ?? input;')
      expect(source).toContain('body: undefined')
    })

    it('uses undefined body for HEAD requests', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'HEAD' },
        bodyField: 'body',
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('const bodySource = input["body"] ?? input;')
      expect(source).toContain('body: undefined')
    })

    it('avoids double-stringify when bodyField value is already a string', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        bodyField: 'body',
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain("typeof bodySource === 'string'")
    })
  })

  describe('timeoutMs handling', () => {
    it('includes timeoutMs in manifest', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        timeoutMs: 5000,
      })

      expect(skill.manifest.timeoutMs).toBe(5000)
    })

    it('adds timeout code to source when timeoutMs provided', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        timeoutMs: 3000,
      })

      const source = skill.manifest.sourceCode as string
      // The controller is declared outside the try so the catch handler can clear
      // the timer; declaring it inside made every real failure a ReferenceError.
      expect(source).toContain('let controller = null')
      expect(source).toContain('controller = new AbortController()')
      expect(source).toContain('setTimeout(() => controller.abort(), 3000)')
      expect(source).toContain('signal: controller.signal,')
      expect(source).toContain('clearTimeout(timeoutId)')
    })

    it('does not add timeout code when timeoutMs not provided', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).not.toContain('AbortController')
      expect(source).not.toContain('setTimeout')
      expect(source).not.toContain('signal: controller.signal')
      expect(source).not.toContain('clearTimeout')
    })
  })

  describe('secrets handling', () => {
    it('does not include actual secrets in source code', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        auth: {
          type: 'bearer',
          token: 'actual-secret-token',
          credentialEnvKeyMap: {
            token: { envVar: 'TOKEN_ENV' },
          },
        },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).not.toContain('actual-secret-token')
      expect(source).toContain('${TOKEN_ENV}')
    })

    it('does not include actual secrets in manifest', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        auth: {
          type: 'basic',
          username: 'actual-user',
          password: 'actual-password',
        },
      })

      expect(skill.manifest.auth).toEqual({
        type: 'basic',
        username: '${AUTH_USERNAME}',
        password: '${AUTH_PASSWORD}',
      })
      expect(JSON.stringify(skill.manifest)).not.toContain('actual-user')
      expect(JSON.stringify(skill.manifest)).not.toContain('actual-password')
    })

    it('redacts Authorization header in request logging', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        auth: {
          type: 'bearer',
          token: 'secret',
        },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('redactedHeaders.Authorization = "[REDACTED]"')
    })

    it('redacts api-key header in request logging', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        auth: {
          type: 'api_key',
          apiKey: 'secret',
          header: 'api-key',
        },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('redactedHeaders["api-key"] = "[REDACTED]"')
    })
  })

  describe('response parsing', () => {
    it('handles JSON responses', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('contentType.includes("application/json")')
      expect(source).toContain('responseData = await res.json()')
    })

    it('handles non-JSON responses', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('const text = await res.text()')
      expect(source).toContain('responseData = text ? { text } : null')
    })

    it('handles empty responses', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('responseData = text ? { text } : null')
    })

    it('handles malformed JSON gracefully', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('catch (parseErr)')
      expect(source).toContain('responseData = null')
    })
  })

  describe('structured output', () => {
    it('returns structured result with all required fields', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('success: false')
      expect(source).toContain('error: null')
      expect(source).toContain('system:')
      expect(source).toContain('action:')
      expect(source).toContain('request: null')
      expect(source).toContain('response: null')
      expect(source).toContain('error: null')
    })

    it('includes request details in result', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('result.request = { input: input, endpoint: resolvedEndpoint, method:')
      expect(source).toContain('headers: redactedHeaders')
    })

    it('includes response details in result on success', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('result.response = { status: res.status, data: responseData }')
    })

    it('includes error details in result on failure', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('result.error = err instanceof Error ? err.message : String(err)')
    })
  })

  describe('dry-run behavior', () => {
    it('returns early with not-connected result when no endpoint resolved', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('if (!resolvedEndpoint) {')
      expect(source).toContain('result.success = false')
      expect(source).toContain('result.success = false')
      expect(source).toContain('result.error = "Not connected: required endpoint is not configured"')
      expect(source).toContain('return result')
    })

    it('does not make fetch call in dry-run mode', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      const dryRunSection = source.split('if (!resolvedEndpoint) {')[1].split('return result;')[0]
      expect(dryRunSection).not.toContain('fetch(')
    })
  })

  describe('the approval gate is author-set', () => {
    // The author declares `confirmBeforeSend` on Skills that act on external
    // systems; the factory carries it straight through.
    const readOnly = { ...baseOptions, action: 'analyze-anything' };

    it('gates a Skill the author marks confirmBeforeSend and leaves the rest open', () => {
      const gated = createExternalActionSkill({ ...readOnly, confirmBeforeSend: true });
      expect(gated.confirmBeforeSend).toBe(true);
      const ungated = createExternalActionSkill({ ...readOnly });
      expect(ungated.confirmBeforeSend).toBeUndefined();
    });

    it('carries confirmBeforeSend through to the built Skill', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        action: 'publish-thing',
        confirmBeforeSend: true,
      });
      expect(skill.confirmBeforeSend).toBe(true);
    });
  });

  describe('configSchema and custom manifest properties', () => {
    it('includes configSchema in manifest', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        configSchema: { type: 'object', properties: { apiKey: { type: 'string' }, timeout: { type: 'number' } } },
      })

      expect(skill.manifest.configSchema).toEqual({ type: 'object', properties: { apiKey: { type: 'string' }, timeout: { type: 'number' } } })
    })

    it('includes system and action in manifest', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      expect(skill.manifest.system).toBe('test-system')
      expect(skill.manifest.action).toBe('test-action')
    })
  })
})

describe('authoring presets (OD-35 D1)', () => {
  // Two Tools built moments apart differ only in their timestamps; strip them
  // so structural equivalence is about everything the author and the runtime see.
  function withoutTimestamps(tool: any) {
    const { createdAt, updatedAt, ...rest } = tool
    expect(createdAt).toBeInstanceOf(Date)
    expect(updatedAt).toBeInstanceOf(Date)
    return rest
  }

  // An explicit `confirmBeforeSend: false` and an omitted one are the same gate
  // (`gateOf` reads `=== true`); the preset writes the decision down instead of
  // leaving it to omission. Strip the flag and compare the gate outcome instead.
  function gateNormalized(tool: any) {
    const { confirmBeforeSend, ...rest } = withoutTimestamps(tool)
    return { rest, gated: confirmBeforeSend === true }
  }

  const handler = async (input: any) => ({ analyzed: input })
  const base = {
    id: 'preset-test',
    name: 'Preset Test',
    description: 'Structural equivalence fixture',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: {} },
    isSkill: true,
    handler,
  }

  it('readOnlyAnalyzer produces the hand-written ungated equivalent', () => {
    const preset = gateNormalized(readOnlyAnalyzer({ ...base }))
    const handwritten = gateNormalized(createDeclarativeCodeSkill({ ...base }))
    expect(preset.rest).toEqual(handwritten.rest)
    expect(preset.gated).toBe(false)
    expect(handwritten.gated).toBe(false)
  })

  it('gatedMutator produces the hand-written gated equivalent and wins over a conflicting flag', () => {
    const preset = gatedMutator({ ...base })
    const handwritten = createDeclarativeCodeSkill({ ...base, confirmBeforeSend: true })
    expect(withoutTimestamps(preset)).toEqual(withoutTimestamps(handwritten))
    // The preset is the reviewed claim: an author passing confirmBeforeSend: false
    // to a mutator still gets a gated Skill.
    const overridden = gatedMutator({ ...base, confirmBeforeSend: false })
    expect(overridden.confirmBeforeSend).toBe(true)
  })

  it('scheduledWorker produces the hand-written schedule-trigger equivalent', () => {
    const preset = scheduledWorker({ ...base, schedule: { cron: '*/5 * * * *' } })
    const handwritten = createDeclarativeCodeSkill({
      ...base,
      triggers: [{ kind: 'schedule', cron: '*/5 * * * *' }],
    })
    expect(withoutTimestamps(preset)).toEqual(withoutTimestamps(handwritten))
  })

  it('eventWorker produces the hand-written event-trigger equivalent', () => {
    const preset = eventWorker({ ...base, eventId: 'career.some-skill.completed', on: 'a resume was screened' })
    const handwritten = createDeclarativeCodeSkill({
      ...base,
      triggers: [{ kind: 'event', eventId: 'career.some-skill.completed', on: 'a resume was screened' }],
    })
    expect(withoutTimestamps(preset)).toEqual(withoutTimestamps(handwritten))
  })
})
