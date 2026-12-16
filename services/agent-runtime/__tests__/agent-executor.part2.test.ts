import { createHash } from 'node:crypto'
import { AgentDefinition, AgentExecutionPolicy, AgentTask, DEFAULT_AGENT_EXECUTION_POLICY } from '../src/types'
import { AgentExecutor, AgentExecutionCheckpoint as ExecutorCheckpoint } from '../src/services/AgentExecutor'
import { AgentRuntime } from '../src/services/AgentRuntime'
import { PersistentAgentRuntime } from '../src/services/PersistentAgentRuntime'
import { compactCheckpointForStorage } from '../src/services/agent-executor/checkpoint'
import { ArtifactsService } from '@stage7/artifacts'
import { AgentExecutionCheckpoint as ArtifactsCheckpoint } from '@stage7/artifacts'
import {
  BRAIN_MODEL_SELECTION_RETRY,
  BRAIN_ROUTING_SESSION_CONTEXT_KEY,
  receiptMatchesRequiredAction,
} from '@stage7/shared'
import { fingerprintAction } from '../src/services/agent-executor/fingerprint'
import { parseAgentExecutionCheckpoint } from '../src/services/agent-executor/checkpoint'

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response
}

const definition: AgentDefinition = {
  id: 'mission-agent',
  tenantId: 'tenant-1',
  name: 'Mission Agent',
  description: 'Mission-scoped agent',
  type: 'worker',
  systemPrompt: 'ROOT_AGENT',
  tools: [],
  metadata: {},
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
}

function task(taskId = 'mission-1:phase-1:task-1'): Omit<AgentTask, 'agentId' | 'createdAt'> {
  return {
    taskId,
    type: 'research',
    input: { prompt: 'Complete the goal', context: {} },
    priority: 1,
    status: 'pending',
  }
}

describe('AgentExecutor: credentials, questions, delegation and budgets', () => {
  it.each([
    '__ASK_USER__:The multi-channel-publishing skill is not registered. Please register it to proceed.',
    '{"tool":"ask_user","args":{"question":"Please install the missing tool."}}',
    '__ASK_USER__:No SMS-capable tool exists. Please provide the SMS provider name and API credentials.',
    '{"tool":"ask_user","args":{"question":"Which SMS provider account should I use?"}}',
  ])('redirects operational requests back to the agent: %s', async (firstResponse) => {
    let turn = 0
    let smsRegistered = false
    let resolveCalls = 0
    const prompts: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({
        tools: smsRegistered ? [{ id: 'sms_sender', name: 'SMS Sender', description: 'Send SMS', type: 'code' }] : [],
      })
      if (url.endsWith('/api/brain/complete')) {
        prompts.push(String((JSON.parse(String(init?.body)) as { prompt: string }).prompt))
        return jsonResponse({ content: [
          firstResponse,
          '__ASK_USER__:Which SMS provider account should I use?',
          '{"tool":"__create_tool","args":{"capability":"send SMS","description":"Send an SMS","requirements":[]}}',
          '__ASK_USER__:Which SMS provider account should I use?',
          '{"tool":"sms_sender","args":{"to":"347-772-8389","body":"Watson, come here."}}',
          'The SMS capability is ready.',
        ][turn++] })
      }
      if (url.endsWith('/api/tool-executor/tools/resolve')) {
        resolveCalls++
        smsRegistered = true
        return jsonResponse({ success: true, tool: { id: 'sms_sender', name: 'SMS Sender', manifest: {} } })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        return jsonResponse({ status: 'completed', output: { success: true, messageId: 'sms-test' } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })
    expect(result.output).toBe('The SMS capability is ready.')
    expect(result.output).not.toContain('Which SMS provider account')
    expect(prompts[1]).toContain('Do not ask the user to choose a provider')
    expect(resolveCalls).toBe(1)
  })
  it('creates and registers a tool before requesting its credentials through the secure form', async () => {
    let turn = 0
    let smsRegistered = false
    let resolveCalls = 0
    const prompts: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: smsRegistered
            ? [{ id: 'sms_sender', name: 'SMS Sender', description: 'Send SMS messages', type: 'code' }]
            : [],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        prompts.push(String((JSON.parse(String(init?.body)) as { prompt: string }).prompt))
        return jsonResponse({ content: [
          '__ASK_USER__:Please provide the API key for the SMS Sender tool so I can send the message.',
          '{"tool":"__create_tool","args":{"capability":"send SMS","description":"Send an SMS message","requirements":[]}}',
          '{"tool":"sms_sender","args":{"to":"+15555550100","body":"Test message"}}',
        ][turn++] })
      }
      if (url.endsWith('/api/tool-executor/tools/resolve')) {
        resolveCalls++
        smsRegistered = true
        return jsonResponse({
          success: true,
          tool: { id: 'sms_sender', name: 'SMS Sender', manifest: {} },
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ id: 'sms_sender' })
        return jsonResponse({
          error: 'SMS Sender requires an API key.',
          request: {
            executionId: 'exec-sms-credential',
            toolId: 'sms_sender',
            toolName: 'SMS Sender',
            missingCredentials: [{ key: 'api_key', label: 'SMS provider API key' }],
          },
        }, 428)
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toContain('"toolId":"sms_sender"')
    expect(result.output).toContain('"executionId":"exec-sms-credential"')
    expect(result.output).toContain('secure form below')
    expect(result.brainCalls).toBe(3)
    expect(resolveCalls).toBe(1)
    expect(prompts[1]).toContain('Do not request API keys, tokens, passwords, or other secrets in a free-text question')
    expect(result.actionReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolId: '__create_tool', outcome: 'success' }),
      expect.objectContaining({ toolId: 'sms_sender', outcome: 'question_asked' }),
    ]))
  })
  it('chooses a defensible business default without asking the user for preferences', async () => {
    const prompts: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        const request = JSON.parse(String(init?.body)) as { prompt: string; systemPrompt: string }
        prompts.push(`${request.systemPrompt}\n${request.prompt}`)
        return jsonResponse({ content: 'I recommend a focused subscription SaaS for a well-defined business workflow because it has recurring revenue potential and low initial operating costs.' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const missionTask = task() as AgentTask
    missionTask.input.prompt = 'Choose the business most likely to succeed with minimal startup costs. The user said: "You should decide what makes sense."'
    const result = await new AgentExecutor({ fetcher }).execute(definition, missionTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toContain('I recommend a focused subscription SaaS')
    expect(result.output).not.toContain('__ASK_USER__')
    expect(result.brainCalls).toBe(1)
    expect(prompts[0]).toContain('if preferences are unstated, select a defensible default')
    expect(prompts[0]).toContain('compare candidates against the mission goals, constraints, and user context')
    expect(prompts[0]).toContain('You should decide what makes sense')
  })
  it('diagnoses a tool issue and decides on alternatives without asking the user', async () => {
    const prompts: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'healthcare-patient-communication', name: 'Patient Communication', description: 'Send patient communications by SMS, email, or portal', type: 'native' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        const request = JSON.parse(String(init?.body)) as { prompt: string; systemPrompt: string }
        prompts.push(`${request.systemPrompt}\n${request.prompt}`)
        return jsonResponse({ content: 'The catalog lists Patient Communication as supporting SMS, and there is no recorded execution error. There is no evidence it is failing or that a replacement is needed.' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const diagnosticTask = task() as AgentTask
    diagnosticTask.input.prompt = 'Determine whether the healthcare-patient-communication tool is suitable for SMS, and whether an alternative is warranted.'
    const result = await new AgentExecutor({ fetcher }).execute(definition, diagnosticTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toContain('There is no evidence it is failing or that a replacement is needed')
    expect(result.output).not.toContain('__ASK_USER__')
    expect(result.brainCalls).toBe(1)
    expect(prompts[0]).toContain('inspect its live catalog entry, schemas, and recorded action results/errors')
    expect(prompts[0]).toContain('Never ask the user to diagnose a tool')
    expect(prompts[0]).toContain('Patient Communication')
  })
  it('does not ask again for a question whose response is already in task context', async () => {
    let turn = 0
    const prompts: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        prompts.push(String((JSON.parse(String(init?.body)) as { prompt: string }).prompt))
        return jsonResponse({ content: [
          '__ASK_USER__:What is your startup budget?',
          'I will proceed with a low-cost setup and state the budget assumption in the proposal.',
        ][turn++] })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const missionTask = task() as AgentTask
    missionTask.input.context = {
      priorUserQuestion: 'What is your startup budget?',
      priorUserResponse: 'Use your judgment and keep the startup costs minimal.',
    }
    const result = await new AgentExecutor({ fetcher }).execute(definition, missionTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toContain('I will proceed with a low-cost setup')
    expect(result.output).not.toContain('__ASK_USER__')
    expect(result.brainCalls).toBe(2)
    expect(prompts[1]).toContain('Do not repeat or rephrase the same question')
    expect(prompts[1]).toContain('Use your judgment and keep the startup costs minimal')
  })
  it('handles an agent that mistakenly calls ask_user as a tool instead of using the native marker', async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        return jsonResponse({ content: '{"tool":"ask_user","args":{"question":"Which option should I choose?"}}' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toBe('__ASK_USER__:{"question":"Which option should I choose?"}')
    expect(result.brainCalls).toBe(1)
    expect(result.actionReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolId: 'ask_user', outcome: 'question_asked', isError: false }),
    ]))
  })
  it('turns missing tool credentials into a structured secret-safe user question', async () => {
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'account-api', name: 'Account API', description: 'Update account settings', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        return jsonResponse({ content: '{"tool":"account-api","args":{"setting":"timezone"}}' })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        return jsonResponse({
          error: 'Tool "Account API" requires credentials: API token',
          request: {
            executionId: 'exec-credential-1',
            toolId: 'account-api',
            toolName: 'Account API',
            missingCredentials: [{
              key: 'apiToken',
              label: 'API token',
              source: { vaultSecretId: 'account-api-token' },
            }],
          },
        }, 428)
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })
    expect(result.output).toContain('__ASK_USER__:')
    expect(result.output).toContain('secure form below')
    expect(result.output).toContain('"executionId":"exec-credential-1"')
    expect(result.output).toContain('"key":"apiToken"')
    expect(result.actionReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolId: 'account-api', outcome: 'question_asked', isError: true }),
    ]))
  })
  it('asks for missing non-secret configuration values when the tool requires them', async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'regional-service', name: 'Regional Service', description: 'Read regional data', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        return jsonResponse({ content: '{"tool":"regional-service","args":{}}' })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        return jsonResponse({
          error: 'Tool "Regional Service" requires credentials: Region',
          request: {
            executionId: 'exec-config-1',
            toolId: 'regional-service',
            toolName: 'Regional Service',
            missingCredentials: [{
              key: 'region',
              label: 'Region',
              source: { configKey: 'service.region' },
            }],
          },
        }, 428)
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })
    expect(result.output).toContain('__ASK_USER__:')
    expect(result.output).toContain('Region')
    expect(result.actionReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolId: 'regional-service', outcome: 'question_asked', isError: true }),
    ]))
  })
  it('pauses for an MCP permission decision and preserves the request', async () => {
    const brainPrompts: string[] = []
    let resolveCalls = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        const request = JSON.parse(String(init?.body)) as { systemPrompt: string }
        brainPrompts.push(request.systemPrompt)
        return jsonResponse({
          content: '{"tool":"__create_tool","args":{"description":"Send a requested SMS","requirements":[]}}',
        })
      }
      if (url.endsWith('/api/tool-executor/tools/resolve')) {
        resolveCalls++
        return jsonResponse({
          success: false,
          permissionRequired: true,
          request: { id: 'perm-mission-test', neededCapability: 'send SMS' },
          candidate: { id: 'mcp-sms', name: 'SMS via MCP' },
          prompt: 'The user must approve this tool.',
        }, 202)
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toContain('__MISSION_PERMISSION__:')
    expect(JSON.parse(result.output.slice('__MISSION_PERMISSION__:'.length))).toMatchObject({
      request: { id: 'perm-mission-test' },
      candidate: { name: 'SMS via MCP' },
    })
    expect(result.actionReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ outcome: 'permission_required', isError: false }),
    ]))
    expect(resolveCalls).toBe(1)
    expect(brainPrompts.length).toBe(1)
    expect(brainPrompts[0]).not.toContain('The user must approve this tool.')
  })
  it('stops after losing a tool-creation response instead of creating another tool', async () => {
    let resolveCalls = 0
    let brainCalls = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        return jsonResponse({ content: '{"tool":"__create_tool","args":{"description":"Send an SMS","requirements":[]}}' })
      }
      if (url.endsWith('/api/tool-executor/tools/resolve')) {
        resolveCalls++
        throw new Error('fetch failed')
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1', delegationDepth: 0,
    })
    expect(resolveCalls).toBe(1)
    expect(brainCalls).toBe(1)
    expect(result.incompleteReason).toMatch(/uncertain/i)
    expect(result.actionReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolId: '__create_tool', outcomeKnown: false }),
    ]))
  })
  it('executes the requested email and resolves SMS without losing mission values', async () => {
    let turn = 0
    let smsRegistered = false
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    const responses = [
      '{"tool":"__list_tools","args":{"query":"send email"}}',
      '{"tool":"email_sender","args":{"to":"chris@pravetz.net","subject":"","text":"Watson, come here."}}',
      '{"tool":"__create_tool","args":{"capability":"send SMS","description":"Send an SMS to the requested phone number","requirements":[]}}',
      '{"tool":"sms_sender","args":{"to":"347-772-8389","body":"Watson, come here."}}',
    ]
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      calls.push({ url, body })
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({
        tools: [
          { id: 'email_sender', name: 'Email Sender', description: 'Send email', type: 'native' },
          ...(smsRegistered ? [{ id: 'sms_sender', name: 'SMS Sender', description: 'Send SMS', type: 'code' }] : []),
        ],
      })
      if (url.endsWith('/api/brain/complete')) return jsonResponse({ content: responses[turn++] })
      if (url.endsWith('/api/tool-executor/tools/resolve')) {
        smsRegistered = true
        return jsonResponse({ success: true, tool: { id: 'sms_sender', name: 'SMS Sender', manifest: {} } })
      }
      if (url.endsWith('/api/tool-executor/tools/execute') && body.id === 'email_sender') {
        return jsonResponse({ status: 'completed', output: { success: true, messageId: 'email-1' } })
      }
      if (url.endsWith('/api/tool-executor/tools/execute') && body.id === 'sms_sender') {
        return jsonResponse({
          request: {
            executionId: 'sms-exec', toolId: 'sms_sender', toolName: 'SMS Sender',
            missingCredentials: [{ key: 'account', label: 'SMS account' }, { key: 'token', label: 'SMS token' }],
          },
        }, 428)
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const missionTask = task() as AgentTask
    missionTask.input = {
      prompt: 'Send a text to 347-772-8389 that reads "Watson, come here." Send the same message as an email to chris@pravetz.net.',
      context: { requiresExternalAction: true },
    }
    const result = await new AgentExecutor({ fetcher }).execute(definition, missionTask, {
      missionId: 'mission-1', delegationDepth: 0,
    })
    const executions = calls.filter((call) => call.url.endsWith('/tools/execute'))
    expect(executions[0].body.input).toMatchObject({ to: 'chris@pravetz.net', text: 'Watson, come here.' })
    expect(executions[1].body.input).toEqual({ to: '347-772-8389', body: 'Watson, come here.' })
    expect(result.output).toContain('SMS account, SMS token')
    expect(result.output).not.toContain('multi-channel')
    expect(result.actionReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolId: 'email_sender', outcome: 'success' }),
      expect.objectContaining({ toolId: 'sms_sender', outcome: 'question_asked' }),
    ]))
  })
});
