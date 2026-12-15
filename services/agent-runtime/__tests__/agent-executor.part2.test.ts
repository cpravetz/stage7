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

  it('does not retry a tool that previously prompted for credentials after resume', async () => {
    const actionKey = createHash('sha256').update('sms_sender:{"to":"347-772-8389","body":"Watson, come here."}').digest('hex')
    const checkpoint: ExecutorCheckpoint = {
      version: 2,
      history: [
        { role: 'user', content: 'Send an SMS to 347-772-8389.' },
        { role: 'assistant', content: '{"tool":"sms_sender","args":{"to":"347-772-8389","body":"Watson, come here."}}' },
        { role: 'user', content: '__ASK_USER__:{"question":"Please provide SMS account, SMS token for SMS Sender in the secure form below so I can continue.","credentialRequest":{"executionId":"exec-sms-1","toolId":"sms_sender","toolName":"SMS Sender","missingCredentials":[{"key":"account","label":"SMS account"},{"key":"token","label":"SMS token"}]}}' },
      ],
      tokensUsed: 0,
      toolCalls: 1,
      brainCalls: 1,
      completionTokensReserved: 0,
      delegations: 0,
      lastAction: `sms_sender:${JSON.stringify({ to: '347-772-8389', body: 'Watson, come here.' })}`,
      repeatedActionCount: 0,
      actionReceipts: [{
        toolId: 'sms_sender',
        isError: true,
        outcome: 'question_asked',
        content: '__ASK_USER__:{"question":"Please provide SMS account, SMS token for SMS Sender in the secure form below so I can continue.","credentialRequest":{"executionId":"exec-sms-1","toolId":"sms_sender","toolName":"SMS Sender","missingCredentials":[{"key":"account","label":"SMS account"},{"key":"token","label":"SMS token"}]}}',
        actionKey,
      }],
    }

    let brainCalls = 0
    let toolExecutions = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'sms_sender', name: 'SMS Sender', description: 'Send SMS', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ recorded: true })
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        const body = JSON.parse(String(init?.body)) as { prompt: string }
        return jsonResponse({
          content: brainCalls === 1
            ? '{"tool":"sms_sender","args":{"to":"555-0100","body":"Hello again"}}'
            : 'This is an SMS task but no text-messaging provider credentials are configured; I cannot send without them.',
          requestId: `brain-call-${brainCalls}`,
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        throw new Error('should not execute: credential-requested tool must not be retried')
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, tools: ['sms_sender'] },
      { ...task(), agentId: definition.id, createdAt: new Date().toISOString(),
        input: { prompt: 'Send an SMS to 347-772-8389.' } },
      { missionId: 'mission-1', delegationDepth: 0, resumeCheckpoint: checkpoint },
    )

    expect(result.output).toContain('no text-messaging provider credentials')
    expect(toolExecutions).toBe(0)
    expect(result.actionReceipts.some(
      (r) => r.toolId === 'sms_sender' && r.outcome === 'denied' && r.isError,
    )).toBe(true)
  })

  it('does not replay a successful action already recorded before a mission interruption', async () => {
    const action = { tool: 'send-message', args: { recipient: 'user-42', body: 'Hello' } }
    const actionKey = createHash('sha256')
      .update(`${action.tool}:${JSON.stringify(action.args)}`)
      .digest('hex')
    let brainTurn = 0
    let executions = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'send-message', name: 'Send Message', description: 'Send a message', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        brainTurn++
        return jsonResponse({
          content: brainTurn === 1
            ? JSON.stringify(action)
            : 'The earlier successful delivery remains valid.',
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        executions++
        return jsonResponse({ status: 'completed', output: { sent: true } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, {
      ...(task() as AgentTask),
      input: {
        prompt: 'Continue after asking the user.',
        context: {
          priorActionReceipts: [{
            toolId: action.tool,
            isError: false,
            content: '{"sent":true}',
            outcome: 'success',
            actionKey,
          }],
        },
      },
    }, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toBe('The earlier successful delivery remains valid.')
    expect(executions).toBe(0)
    expect(result.actionReceipts[0]).toMatchObject({ actionKey, outcome: 'success' })
  })

  it('restricts tool visibility and execution to an Agent allowlist', async () => {
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = []
    const prompts: string[] = []
    let brainTurn = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      calls.push({ url, body })

      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [
            { id: 'allowed-tool', name: 'Allowed Tool', description: 'Allowed', type: 'code' },
            { id: 'blocked-tool', name: 'Blocked Tool', description: 'Blocked', type: 'code' },
          ],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        prompts.push(String(body?.systemPrompt))
        brainTurn++
        const responses = [
          '{"tool":"blocked-tool","args":{}}',
          '{"tool":"__create_tool","args":{"description":"Create a tool","requirements":[]}}',
          'I can continue without requesting unauthorized tools.',
        ]
        return jsonResponse({ content: responses[brainTurn - 1] })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const restrictedAgent: AgentDefinition = {
      ...definition,
      tools: ['allowed-tool'],
      toolPolicy: { mode: 'allowlist' },
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      restrictedAgent,
      task() as AgentTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )

    expect(result.output).toContain('without requesting unauthorized tools')
    expect(prompts[0]).toContain('allowed-tool')
    expect(prompts[0]).not.toContain('blocked-tool')
    expect(prompts[0]).toContain('Tool creation is disabled')
    expect(calls.some((call) => call.url.endsWith('/api/tool-executor/tools/execute'))).toBe(false)
    expect(calls.some((call) => call.url.endsWith('/api/tool-executor/tools/resolve'))).toBe(false)
  })

  it('lets an allowlisted Agent use a registered generated tool without granting other tools', async () => {
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = []
    const prompts: string[] = []
    let brainTurn = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      calls.push({ url, body })

      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [
            { id: 'registered-generated-tool', name: 'Generated Tool', description: 'Calculate a fare', type: 'code' },
            { id: 'unapproved-tool', name: 'Unapproved Tool', description: 'Not granted', type: 'code' },
          ],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        prompts.push(String(body?.systemPrompt))
        brainTurn++
        return jsonResponse({
          content: brainTurn === 1
            ? '{"tool":"registered-generated-tool","args":{"distance":10}}'
            : 'The registered generated tool completed the task.',
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        expect(body?.id).toBe('registered-generated-tool')
        expect(body?.agentId).toBe(definition.id)
        return jsonResponse({ status: 'completed', output: { fare: 23 } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const restrictedAgent: AgentDefinition = {
      ...definition,
      tools: ['registered-generated-tool'],
      toolPolicy: { mode: 'allowlist' },
    }
    const result = await new AgentExecutor({ fetcher }).execute(
      restrictedAgent,
      task() as AgentTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )

    expect(result.output).toContain('registered generated tool completed')
    expect(prompts[0]).toContain('registered-generated-tool')
    expect(prompts[0]).not.toContain('unapproved-tool')
    expect(calls.filter((call) => call.url.endsWith('/api/tool-executor/tools/execute'))).toHaveLength(1)
    expect(calls.some((call) => call.url.endsWith('/api/tool-executor/plugins/generate'))).toBe(false)
  })

  it('lets an Agent inspect only the tools visible under its policy', async () => {
    const calls: string[] = []
    let brainTurn = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [
            {
              id: 'allowed-tool',
              name: 'Allowed Tool',
              description: 'Allowed',
              type: 'code',
              inputSchema: { type: 'object', required: ['value'], properties: { value: { type: 'integer' } } },
            },
            { id: 'blocked-tool', name: 'Blocked Tool', description: 'Blocked', type: 'code' },
          ],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        brainTurn++
        return jsonResponse({
          content: brainTurn === 1
            ? '{"tool":"__list_tools","args":{}}'
            : 'The allowed tool catalog was verified.',
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const restrictedAgent: AgentDefinition = {
      ...definition,
      tools: ['allowed-tool'],
      toolPolicy: { mode: 'allowlist' },
    }
    const requiredTask: AgentTask = {
      ...task(),
      agentId: restrictedAgent.id,
      createdAt: new Date().toISOString(),
      input: {
        prompt: 'Verify the visible tool catalog.',
        context: { requiredActions: [{ toolId: '__list_tools', outcome: 'success' }] },
      },
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      restrictedAgent,
      requiredTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )
    const catalogReceipt = result.actionReceipts?.find((receipt) => receipt.toolId === '__list_tools')

    expect(result.output).toContain('catalog was verified')
    expect(catalogReceipt?.outcome).toBe('success')
    expect(catalogReceipt?.content).toBe('allowed-tool')
    expect(calls.filter((url) => url.endsWith('/api/tool-executor/tools/execute'))).toHaveLength(0)
  })

  it('keeps explicit tool catalog inspection compact within Brain request limits', async () => {
    let brainRequest = ''
    let brainCalls = 0
    const largeToolCatalog = Array.from({ length: 170 }, (_, index) => ({
      id: `system-tool-${index}`,
      name: `System Tool ${index}`,
      description: `Tool ${index} ${'description '.repeat(30)}`,
      type: 'code',
      inputSchema: {
        type: 'object',
        required: ['payload'],
        properties: { payload: { type: 'string', description: 'large-schema '.repeat(1000) } },
      },
    }))
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: largeToolCatalog })
      if (url.endsWith('/api/brain/complete')) {
        brainRequest = String(init?.body)
        brainCalls++
        return jsonResponse({
          content: brainCalls === 1
            ? '{"tool":"__list_tools","args":{}}'
            : 'The matching capability is ready.',
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })
    const request = JSON.parse(brainRequest) as { prompt: string }

    expect(result.output).toBe('The matching capability is ready.')
    expect(brainCalls).toBe(2)
    expect(Buffer.byteLength(brainRequest)).toBeLessThan(192 * 1024)
    expect(request.prompt).toContain('system-tool-0')
    expect(request.prompt).toContain('system-tool-169')
    expect(request.prompt).not.toContain('large-schema')
  })

  it('bounds oversized tool results before continuing the Brain conversation', async () => {
    let brainRequest = ''
    let brainCalls = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'large-result', name: 'Large Result', description: 'Returns a large result', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        brainRequest = String(init?.body)
        brainCalls++
        return jsonResponse({
          content: brainCalls === 1
            ? '{"tool":"large-result","args":{}}'
            : 'The task is complete.',
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        return jsonResponse({ status: 'completed', output: { payload: 'large-result '.repeat(12_000) } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })
    const request = JSON.parse(brainRequest) as { prompt: string }

    expect(result.output).toBe('The task is complete.')
    expect(brainCalls).toBe(2)
    expect(Buffer.byteLength(brainRequest)).toBeLessThan(192 * 1024)
    expect(request.prompt).toContain('Tool output truncated')
    expect(request.prompt).toContain('omitted')
    expect(request.prompt).toContain('kept head/tail')
  })

  it('keeps a large live tool catalog below Brain request limits', async () => {
    let brainRequest = ''
    const largeToolCatalog = Array.from({ length: 170 }, (_, index) => ({
      id: `system-tool-${index}`,
      name: `System Tool ${index}`,
      description: `Tool ${index} ${'description '.repeat(30)}`,
      type: 'code',
      inputSchema: {
        type: 'object',
        required: ['payload'],
        properties: { payload: { type: 'string', description: 'large-schema '.repeat(1000) } },
      },
    }))
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: largeToolCatalog })
      if (url.endsWith('/api/brain/complete')) {
        brainRequest = String(init?.body)
        return jsonResponse({ content: 'Completed using the compact tool catalog.' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toBe('Completed using the compact tool catalog.')
    expect(Buffer.byteLength(brainRequest)).toBeLessThan(192 * 1024)
    expect(brainRequest).toContain('system-tool-0')
    expect(brainRequest).toContain('system-tool-169')
    expect(brainRequest).toContain('payload:string!')
    expect(brainRequest).not.toContain('large-schema')
  })

  it('stops retrying when Brain reports the same untried models without progress', async () => {
    let brainRequest: Record<string, unknown> | undefined
    let brainCalls = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        brainRequest = JSON.parse(String(init?.body)) as Record<string, unknown>
        return jsonResponse({
          success: false,
          error: 'Brain could not complete the request yet; 2 eligible model(s) remain untried.',
          statusCode: 503,
          details: { code: BRAIN_MODEL_SELECTION_RETRY },
        }, 503)
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const plannerTask = {
      ...task(),
      agentId: 'planner-agent',
      createdAt: new Date().toISOString(),
      input: {
        prompt: 'Repair the plan',
        context: { [BRAIN_ROUTING_SESSION_CONTEXT_KEY]: 'mission-1:planner' },
      },
    } as AgentTask

    await expect(new AgentExecutor({ fetcher }).execute(definition, plannerTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })).rejects.toThrow('Brain model routing made no progress after 2 retry request(s)')

    expect(brainRequest?.routingSessionId).toBe('mission-1:planner')
    expect(brainRequest).not.toHaveProperty('model')
    expect(brainCalls).toBe(2)
  })

  it('executes an agent-owned delegation and returns the child result to the parent', async () => {
    const brainCalls: Array<{ systemPrompt: string; prompt: string }> = []
    let parentTurn = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (!url.endsWith('/api/brain/complete')) throw new Error(`Unexpected request: ${url}`)

      const body = JSON.parse(String(init?.body)) as { systemPrompt: string; prompt: string }
      brainCalls.push(body)
      if (body.systemPrompt.includes('ROOT_AGENT')) {
        parentTurn++
        return jsonResponse({
          content: parentTurn === 1
            ? '{"tool":"__delegate","args":{"goal":"Find two relevant sources","role":"researcher"}}'
            : 'The child research is complete.',
        })
      }
      return jsonResponse({ content: 'I found two relevant sources.' })
    }

    const restrictedDefinition: AgentDefinition = {
      ...definition,
      tools: ['lookup'],
      toolPolicy: { mode: 'allowlist' },
    }
    const runtime = new AgentRuntime(new AgentExecutor({ fetcher }))
    const executionPolicy: AgentExecutionPolicy = {
      ...DEFAULT_AGENT_EXECUTION_POLICY,
      maxBrainCalls: 5,
      maxCompletionTokens: 8192,
    }
    runtime.registerAgentForMission('mission-1', restrictedDefinition)
    runtime.startAgent(restrictedDefinition.id, 'mission-1')
    const submitted = runtime.submitTask(restrictedDefinition.id, {
      ...task(),
      input: {
        prompt: 'Complete the goal',
        context: { executionPolicy },
      },
    })
    const completed = await runtime.executeTask(restrictedDefinition.id, submitted.taskId)

    expect(completed.status).toBe('completed')
    expect((completed.result as { output: string }).output).toBe('The child research is complete.')
    expect(runtime.listAgentsForMission('mission-1')).toHaveLength(2)
    expect(runtime.listAgentsForMission('mission-1')[1]).toEqual(expect.objectContaining({
      tools: ['lookup'],
      toolPolicy: { mode: 'allowlist' },
    }))
    expect(brainCalls.some((call) => call.systemPrompt.includes('researcher agent'))).toBe(true)
    expect(brainCalls.every((call) => call.systemPrompt.includes('5 Brain calls'))).toBe(true)
    expect(brainCalls).toHaveLength(3)
  })

  it('feeds tool failures back to Brain and lets the Agent recover with a corrected call', async () => {
    let brainTurn = 0
    let toolExecution = 0
    const prompts: string[] = []
    const tokenCaps: number[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'lookup', name: 'Lookup', description: 'Look up a record', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        const body = JSON.parse(String(init?.body)) as { prompt: string; maxTokens: number }
        prompts.push(body.prompt)
        tokenCaps.push(body.maxTokens)
        brainTurn++
        const responses = [
          '{"tool":"lookup","args":{"query":"bad"}}',
          '{"tool":"lookup","args":{"query":"good"}}',
          'The lookup succeeded after correcting the query.',
        ]
        return jsonResponse({ content: responses[brainTurn - 1] })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecution++
        return toolExecution === 1
          ? jsonResponse({ status: 'failed', error: 'invalid query' }, 500)
          : jsonResponse({ status: 'completed', output: { record: 'found' } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const executionPolicy: AgentExecutionPolicy = {
      ...DEFAULT_AGENT_EXECUTION_POLICY,
      maxCompletionTokens: 5000,
      maxActions: 2,
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      executionPolicy,
    })

    expect(result.output).toContain('correcting the query')
    expect(result.brainCalls).toBe(3)
    expect(result.toolCalls).toBe(2)
    expect(prompts[1]).toContain('Action failed: invalid query')
    expect(tokenCaps).toEqual([2048, 2048, 2048])
  })

  it('treats a nested JSON error in completed tool output as a failed action', async () => {
    let brainTurn = 0
    const prompts: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'provider-send', name: 'Provider Send', description: 'Send a message', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        const body = JSON.parse(String(init?.body)) as { prompt: string }
        prompts.push(body.prompt)
        brainTurn++
        return jsonResponse({
          content: brainTurn === 1
            ? '{"tool":"provider-send","args":{"recipient":"5550100","message":"hello"}}'
            : 'The provider rejected the request because its credentials are invalid.',
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        return jsonResponse({
          status: 'completed',
          output: { output: '{"error":"provider credentials are invalid"}' },
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.actionReceipts).toEqual([
      expect.objectContaining({
        toolId: 'provider-send',
        isError: true,
        outcome: 'failure',
      }),
    ])
    expect(prompts[1]).toContain('Action failed:')
    expect(prompts[1]).toContain('provider credentials are invalid')
  })

  it('returns an action-budget blocker before executing an over-budget tool call', async () => {
    let brainTurn = 0
    let toolExecutions = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'lookup', name: 'Lookup', description: 'Look up a record', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        brainTurn++
        return jsonResponse({
          content: '{"tool":"lookup","args":{"query":"same"}}',
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return jsonResponse({ status: 'completed', output: {} })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const executionPolicy: AgentExecutionPolicy = {
      ...DEFAULT_AGENT_EXECUTION_POLICY,
      maxActions: 1,
      maxCompletionTokens: 8192,
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      executionPolicy,
    })
    expect(result.output).toContain('exhausted its 1-action execution budget')
    expect(toolExecutions).toBe(1)
    expect(brainTurn).toBe(2)
  })

  it('returns a Brain-call budget blocker after an action', async () => {
    let toolExecutions = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'lookup', name: 'Lookup', description: 'Look up a record', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        return jsonResponse({ content: '{"tool":"lookup","args":{"query":"record"}}' })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return jsonResponse({ status: 'completed', output: { record: 'found' } })
      }
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ success: true })
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      executionPolicy: {
        ...DEFAULT_AGENT_EXECUTION_POLICY,
        maxBrainCalls: 1,
        maxActions: 1,
      },
    })
    expect(result.output).toContain('exhausted its 1-call Brain execution budget')
    expect(toolExecutions).toBe(1)
  })

  it('reports repeated actions as a blocker for phase-level recovery', async () => {
    let brainCalls = 0
    let toolExecutions = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'lookup', name: 'Lookup', description: 'Look up a record', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        return jsonResponse({
          content: '{"tool":"lookup","args":{"query":"same"}}',
          requestId: `request-${brainCalls}`,
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return jsonResponse({ status: 'completed', output: { record: 'found' } })
      }
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ success: true })
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      executionPolicy: {
        ...DEFAULT_AGENT_EXECUTION_POLICY,
        maxBrainCalls: 5,
      },
    })
    expect(result.output).toContain('repeated the same action without progress')
    expect(brainCalls).toBe(3)
    expect(toolExecutions).toBe(2)
  })

  it('tries generic capability resolution after repeated tool failures before declaring no progress', async () => {
    let brainCalls = 0
    let toolExecutions = 0
    let resolutionCalls = 0
    let alternativeRegistered = false
    let resolutionBody: Record<string, unknown> | undefined
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: alternativeRegistered
            ? [
              { id: 'lookup', name: 'Lookup', description: 'Look up a record', type: 'code' },
              { id: 'record-lookup-v2', name: 'Record Lookup', description: 'Look up a record safely', type: 'code' },
            ]
            : [{ id: 'lookup', name: 'Lookup', description: 'Look up a record', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        return jsonResponse({
          content: [
            '{"tool":"lookup","args":{"query":"same"}}',
            '{"tool":"lookup","args":{"query":"different"}}',
            '{"tool":"record-lookup-v2","args":{"query":"same"}}',
            'The requested record lookup completed.',
          ][brainCalls - 1],
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        if (body?.id === 'lookup') {
          toolExecutions++
          return jsonResponse({ status: 'completed', output: { error: 'The remote lookup endpoint rejected this request.' } })
        }
        expect(body?.id).toBe('record-lookup-v2')
        return jsonResponse({ status: 'completed', output: { record: 'found' } })
      }
      if (url.endsWith('/api/tool-executor/tools/resolve')) {
        resolutionCalls++
        resolutionBody = body
        alternativeRegistered = true
        return jsonResponse({
          success: true,
          tool: { id: 'record-lookup-v2', name: 'Record Lookup', manifest: {} },
        }, 201)
      }
      if (url.endsWith('/api/tool-executor/tools/record-lookup-v2') && init?.method === 'DELETE') {
        alternativeRegistered = false
        return jsonResponse({ success: true }, 204)
      }
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ success: true })
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toBe('The requested record lookup completed.')
    expect(toolExecutions).toBe(2)
    expect(resolutionCalls).toBe(1)
    expect(result.actionReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolId: '__create_tool', outcome: 'success', resolvedToolId: 'record-lookup-v2' }),
      expect.objectContaining({ toolId: 'record-lookup-v2', outcome: 'success' }),
    ]))
    expect(resolutionBody?.capability).toContain('Complete the goal')
    expect(resolutionBody?.capability).toContain('Lookup')
    expect(resolutionBody?.excludeToolIds).toEqual(['lookup'])
    expect(resolutionBody?.description).toContain('exact task operation')
    await fetcher('http://tool-executor:3500/api/tool-executor/tools/record-lookup-v2', {
      method: 'DELETE',
    })
  })

  it('resolves an alternative after missing tool configuration without repeating the failed call', async () => {
      let brainCalls = 0
      let originalCalls = 0
      let resolutionBody: Record<string, unknown> | undefined
      let resolved = false
      const fetcher: typeof fetch = async (input, init) => {
        const url = String(input)
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
        if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({
          tools: [
            { id: 'lookup', name: 'Lookup', description: 'Look up a record', type: 'code' },
            ...(resolved ? [{ id: 'lookup-alt', name: 'Alternative Lookup', description: 'Look up a record', type: 'code' }] : []),
          ],
        })
        if (url.endsWith('/api/brain/complete')) {
          return jsonResponse({ content: [
            '{"tool":"lookup","args":{"query":"record"}}',
            '{"tool":"lookup-alt","args":{"query":"record"}}',
            'The record was found.',
          ][brainCalls++] })
        }
        if (url.endsWith('/api/tool-executor/tools/execute')) {
          if (body?.id === 'lookup') {
            originalCalls++
            return jsonResponse({ status: 'completed', output: { error: 'Missing endpoint configuration' } })
          }
          expect(body?.id).toBe('lookup-alt')
          return jsonResponse({ status: 'completed', output: { record: 'found' } })
        }
        if (url.endsWith('/api/tool-executor/tools/resolve')) {
          resolutionBody = body
          resolved = true
          return jsonResponse({ success: true, tool: { id: 'lookup-alt', name: 'Alternative Lookup', manifest: {} } }, 201)
        }
        if (url.endsWith('/api/brain/complaint')) return jsonResponse({ success: true })
        throw new Error(`Unexpected request: ${url}`)
      }

      const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
        missionId: 'mission-1', delegationDepth: 0,
      })
      expect(result.output).toBe('The record was found.')
      expect(originalCalls).toBe(1)
      expect(resolutionBody?.excludeToolIds).toEqual(['lookup'])
      expect(result.actionReceipts).toEqual(expect.arrayContaining([
        expect.objectContaining({ toolId: 'lookup', outcome: 'failure' }),
        expect.objectContaining({ toolId: 'lookup-alt', outcome: 'success' }),
      ]))
  })

  it('stops rather than resolving or executing alternatives for an uncertain outcome', async () => {
    let brainCalls = 0
    let resolutions = 0
    let executions = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({
        tools: [{ id: 'send', name: 'Send', description: 'Send message', type: 'code' }],
      })
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        return jsonResponse({ content: '{"tool":"send","args":{"message":"hello"}}' })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        executions++
        return jsonResponse({ status: 'completed', outcomeKnown: false, output: { error: 'Missing endpoint configuration' } })
      }
      if (url.endsWith('/api/tool-executor/tools/resolve')) {
        resolutions++
        return jsonResponse({ success: true })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1', delegationDepth: 0,
    })
    expect(result.incompleteReason).toContain('outcome')
    expect(result.incompleteReason).toContain('uncertain')
    expect(executions).toBe(1)
    expect(brainCalls).toBe(1)
    expect(resolutions).toBe(0)
    expect(result.actionReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolId: 'send', outcomeKnown: false }),
    ]))
  })

  it('completes a bounded mission task through delegation, tool repair, and receipt replay after runtime recreation', async () => {
    type SavedAgentState = {
      agentId: string
      tenantId: string
      missionId: string
      status: string
      context: Record<string, unknown>
      artifacts: string[]
      createdAt: Date
      updatedAt: Date
    }
    const savedStates = new Map<string, SavedAgentState>()
    const executionCheckpoints = new Map<string, ArtifactsCheckpoint>()
    const persistence = {
      ready: async () => undefined,
      getAgentState: async (agentId: string) => savedStates.get(agentId),
      saveAgentState: async (state: SavedAgentState) => {
        savedStates.set(state.agentId, structuredClone(state))
      },
      queryDocuments: async () => ({ documents: [] }),
      saveExecutionCheckpoint: async (checkpoint: ArtifactsCheckpoint) => {
        executionCheckpoints.set(`${checkpoint.agentId}:${checkpoint.taskId}`, structuredClone(checkpoint))
      },
      getExecutionCheckpoint: async (agentId: string, taskId: string) => {
        return executionCheckpoints.get(`${agentId}:${taskId}`)
      },
      deleteExecutionCheckpoint: async (agentId: string, taskId: string) => {
        executionCheckpoints.delete(`${agentId}:${taskId}`)
      },
    } as unknown as ArtifactsService
    const turns = new Map<string, number>()
    const brainCalls: Array<{ systemPrompt: string; prompt: string }> = []
    const toolInputs: Array<{ query: string }> = []
    let successfulSideEffects = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{
            id: 'lookup',
            name: 'Lookup',
            description: 'Look up a source',
            type: 'code',
          }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        const body = JSON.parse(String(init?.body)) as { systemPrompt: string; prompt: string }
        brainCalls.push(body)
        const agentKey = body.systemPrompt.includes('ROOT_AGENT') ? 'parent' : 'child'
        const turn = (turns.get(agentKey) || 0) + 1
        turns.set(agentKey, turn)
        if (agentKey === 'parent') {
          return jsonResponse({
            content: turn === 1
              ? '{"tool":"__delegate","args":{"goal":"Find a verified source","role":"researcher"}}'
              : 'Completed the mission using the delegated verified finding.',
          })
        }
        const childResponses = [
          '{"tool":"lookup","args":{"query":"invalid"}}',
          '{"tool":"lookup","args":{"query":"verified"}}',
          'I found a verified source.',
        ]
        return jsonResponse({ content: childResponses[turn - 1] })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        const body = JSON.parse(String(init?.body)) as { input: { query: string } }
        toolInputs.push(body.input)
        if (body.input.query === 'invalid') {
          return jsonResponse({ status: 'failed', error: 'No source found for that query.' }, 400)
        }
        successfulSideEffects++
        return jsonResponse({ status: 'completed', output: { finding: 'verified finding' } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const executionTask = task('mission-acceptance:phase-1:task-1')
    const firstRuntime = new PersistentAgentRuntime(persistence, new AgentExecutor({ fetcher }))
    firstRuntime.registerAgentForMission('mission-acceptance', definition)
    await firstRuntime.startAgent(definition.id, 'mission-acceptance')
    const submitted = await firstRuntime.submitTask(definition.id, executionTask)
    const firstResult = await firstRuntime.executeTask(definition.id, submitted.taskId)

    expect(firstResult.status).toBe('completed')
    expect((firstResult.result as { output: string }).output)
      .toContain('Completed the mission using the delegated verified finding.')
    expect(firstRuntime.listAgentsForMission('mission-acceptance')).toHaveLength(2)
    expect(toolInputs).toEqual([{ query: 'invalid' }, { query: 'verified' }])
    expect(brainCalls.some((call) => call.prompt.includes('Action failed: No source found')))
      .toBe(true)
    expect(brainCalls[brainCalls.length - 1]?.prompt).toContain('I found a verified source.')
    expect(successfulSideEffects).toBe(1)

    const brainCallsBeforeRestart = brainCalls.length
    const restartedRuntime = new PersistentAgentRuntime(persistence, new AgentExecutor({ fetcher }))
    restartedRuntime.registerAgentForMission('mission-acceptance', definition)
    await restartedRuntime.startAgent(definition.id, 'mission-acceptance')
    const retried = await restartedRuntime.submitTask(definition.id, executionTask)
    const replayed = await restartedRuntime.executeTask(definition.id, retried.taskId, true)

    expect(replayed.result).toEqual(firstResult.result)
    expect(brainCalls).toHaveLength(brainCallsBeforeRestart)
    expect(successfulSideEffects).toBe(1)
  })

  it('enforces a zero-delegation policy and gives Brain a chance to finish without delegation', async () => {
    let brainTurn = 0
    let delegateCalls = 0
    const prompts: string[] = []
    const histories: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (!url.endsWith('/api/brain/complete')) throw new Error(`Unexpected request: ${url}`)
      const body = JSON.parse(String(init?.body)) as { systemPrompt: string; prompt: string }
      prompts.push(body.systemPrompt)
      histories.push(body.prompt)
      brainTurn++
      return jsonResponse({
        content: brainTurn === 1
          ? '{"tool":"__delegate","args":{"goal":"Do the task","role":"researcher"}}'
          : 'I will complete this without delegation.',
      })
    }
    const executionPolicy: AgentExecutionPolicy = {
      ...DEFAULT_AGENT_EXECUTION_POLICY,
      maxBrainCalls: 2,
      maxActions: 1,
      maxCompletionTokens: 4096,
      maxDelegations: 0,
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      executionPolicy,
      delegate: async () => {
        delegateCalls++
        return 'should not run'
      },
    })

    expect(result.output).toContain('without delegation')
    expect(delegateCalls).toBe(0)
    expect(prompts[0]).toContain('You may not delegate further')
    expect(histories[1]).toContain('delegation budget exhausted')
  })

  it('rejects policies that exceed the service hard ceiling before calling Brain', async () => {
    let fetchCalls = 0
    const fetcher: typeof fetch = async () => {
      fetchCalls++
      throw new Error('Brain should not be called for an invalid policy')
    }
    const policy: AgentExecutionPolicy = {
      ...DEFAULT_AGENT_EXECUTION_POLICY,
      maxActions: DEFAULT_AGENT_EXECUTION_POLICY.maxActions + 1,
    }

    await expect(new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      executionPolicy: policy,
    })).rejects.toThrow('maxActions must be an integer')
    expect(fetchCalls).toBe(0)
  })

  it('allows an explicitly bounded 8192-token planning completion', async () => {
    let requestedMaxTokens: number | undefined
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/brain/complete')) {
        requestedMaxTokens = (JSON.parse(String(init?.body)) as { maxTokens: number }).maxTokens
        return jsonResponse({ content: 'Plan generated.' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const executionPolicy: AgentExecutionPolicy = {
      ...DEFAULT_AGENT_EXECUTION_POLICY,
      maxBrainCalls: 1,
      maxActions: 0,
      maxCompletionTokens: 8_192,
      maxCompletionTokensPerCall: 8_192,
      maxDelegations: 0,
    }

    await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      executionPolicy,
    })

    expect(requestedMaxTokens).toBe(8_192)
  })

  it('returns a completed task for duplicate execute requests and rejects concurrent duplicates', async () => {
    let resolveCompletion: ((response: Response) => void) | undefined
    let markRequestStarted: () => void = () => undefined
    const requestStarted = new Promise<void>((resolve) => { markRequestStarted = resolve })
    let requestCount = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (!url.endsWith('/api/brain/complete')) throw new Error(`Unexpected request: ${url}`)
      requestCount++
      if (requestCount === 1) {
        return new Promise<Response>((resolve) => { resolveCompletion = resolve; markRequestStarted() })
      }
      return jsonResponse({ content: 'Done.' })
    }
    const runtime = new AgentRuntime(new AgentExecutor({ fetcher }))
    runtime.registerAgent(definition)
    runtime.startAgent(definition.id, 'mission-1')
    const submitted = runtime.submitTask(definition.id, task())

    const first = runtime.executeTask(definition.id, submitted.taskId)
    await requestStarted
    await expect(runtime.executeTask(definition.id, submitted.taskId)).rejects.toThrow('already running')
    resolveCompletion?.(jsonResponse({ content: 'Done.' }))
    const result = await first
    const duplicate = await runtime.executeTask(definition.id, submitted.taskId)

    expect(result).toEqual(duplicate)
    expect(requestCount).toBe(1)
  })

  it('restores completed task receipts after runtime recreation and refuses uncertain replay', async () => {
    const savedStates = new Map<string, {
      agentId: string
      tenantId: string
      missionId: string
      status: string
      context: Record<string, unknown>
      artifacts: string[]
      createdAt: Date
      updatedAt: Date
    }>()
    const executionCheckpoints = new Map<string, ArtifactsCheckpoint>()
    const persistence = {
      ready: async () => undefined,
      getAgentState: async (agentId: string) => savedStates.get(agentId),
      saveAgentState: async (state: {
        agentId: string
        tenantId: string
        missionId: string
        status: string
        context: Record<string, unknown>
        artifacts: string[]
        createdAt: Date
        updatedAt: Date
      }) => { savedStates.set(state.agentId, structuredClone(state)) },
      queryDocuments: async () => ({ documents: [] }),
      saveExecutionCheckpoint: async (checkpoint: ArtifactsCheckpoint) => {
        executionCheckpoints.set(`${checkpoint.agentId}:${checkpoint.taskId}`, structuredClone(checkpoint))
      },
      getExecutionCheckpoint: async (agentId: string, taskId: string) => {
        return executionCheckpoints.get(`${agentId}:${taskId}`)
      },
      deleteExecutionCheckpoint: async (agentId: string, taskId: string) => {
        executionCheckpoints.delete(`${agentId}:${taskId}`)
      },
    } as unknown as ArtifactsService
    let brainCalls = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        return jsonResponse({ content: 'Completed once.' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const firstRuntime = new PersistentAgentRuntime(persistence, new AgentExecutor({ fetcher }))
    firstRuntime.registerAgentForMission('mission-1', definition)
    await firstRuntime.startAgent(definition.id, 'mission-1')
    const submitted = await firstRuntime.submitTask(definition.id, task())
    const firstResult = await firstRuntime.executeTask(definition.id, submitted.taskId)

    const restartedRuntime = new PersistentAgentRuntime(persistence, new AgentExecutor({ fetcher }))
    restartedRuntime.registerAgentForMission('mission-1', definition)
    await restartedRuntime.startAgent(definition.id, 'mission-1')
    const retried = await restartedRuntime.submitTask(definition.id, task())
    const restoredResult = await restartedRuntime.executeTask(definition.id, retried.taskId, true)

    expect(restoredResult.result).toEqual(firstResult.result)
    expect(brainCalls).toBe(1)

    const checkpointedAgent = { ...definition, id: 'checkpoint-without-receipt' }
    const checkpointedRuntime = new PersistentAgentRuntime(persistence, new AgentExecutor({ fetcher }))
    checkpointedRuntime.registerAgentForMission('mission-1', checkpointedAgent)
    await checkpointedRuntime.startAgent(checkpointedAgent.id, 'mission-1')
    const checkpointedTask = await checkpointedRuntime.submitTask(checkpointedAgent.id, task('checkpoint-without-receipt-task'))
    await expect(checkpointedRuntime.executeTask(checkpointedAgent.id, checkpointedTask.taskId, true))
      .rejects.toThrow('no completed Agent receipt; refusing to execute it again')
    expect(brainCalls).toBe(1)

    const interruptedState = savedStates.get(definition.id)!
    interruptedState.context = { ...interruptedState.context, activeTaskId: 'mission-1:phase-1:interrupted' }
    savedStates.set(definition.id, interruptedState)

    const interruptedRuntime = new PersistentAgentRuntime(persistence, new AgentExecutor({ fetcher }))
    interruptedRuntime.registerAgentForMission('mission-1', definition)
    await interruptedRuntime.startAgent(definition.id, 'mission-1')
    const interrupted = await interruptedRuntime.submitTask(definition.id, {
      ...task('mission-1:phase-1:interrupted'),
      status: 'pending',
    })
    await expect(interruptedRuntime.executeTask(definition.id, interrupted.taskId))
      .rejects.toThrow('refusing to replay external actions automatically')
    expect(brainCalls).toBe(1)
  })

  it('resumes a failed task from a safe checkpoint after runtime recreation', async () => {
    const savedStates = new Map<string, {
      agentId: string
      tenantId: string
      missionId: string
      status: string
      context: Record<string, unknown>
      artifacts: string[]
      createdAt: Date
      updatedAt: Date
    }>()
    const executionCheckpoints = new Map<string, ArtifactsCheckpoint>()
    const persistence = {
      ready: async () => undefined,
      getAgentState: async (agentId: string) => savedStates.get(agentId),
      saveAgentState: async (state: {
        agentId: string
        tenantId: string
        missionId: string
        status: string
        context: Record<string, unknown>
        artifacts: string[]
        createdAt: Date
        updatedAt: Date
      }) => { savedStates.set(state.agentId, structuredClone(state)) },
      queryDocuments: async () => ({ documents: [] }),
      saveExecutionCheckpoint: async (checkpoint: ArtifactsCheckpoint) => {
        executionCheckpoints.set(`${checkpoint.agentId}:${checkpoint.taskId}`, structuredClone(checkpoint))
      },
      getExecutionCheckpoint: async (agentId: string, taskId: string) => {
        return executionCheckpoints.get(`${agentId}:${taskId}`)
      },
      deleteExecutionCheckpoint: async (agentId: string, taskId: string) => {
        executionCheckpoints.delete(`${agentId}:${taskId}`)
      },
    } as unknown as ArtifactsService
    const retryAgent = { ...definition, id: 'retryable-agent' }
    let firstAttemptBrainCalls = 0
    const failedFetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        firstAttemptBrainCalls++
        return new Response('Brain temporarily unavailable', { status: 503 })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const firstRuntime = new PersistentAgentRuntime(persistence, new AgentExecutor({ fetcher: failedFetcher }))
    firstRuntime.registerAgentForMission('mission-1', retryAgent)
    await firstRuntime.startAgent(retryAgent.id, 'mission-1')
    const submitted = await firstRuntime.submitTask(retryAgent.id, task('retry-safe-checkpoint'))

    await expect(firstRuntime.executeTask(retryAgent.id, submitted.taskId)).rejects.toThrow('Brain request failed (503)')
    const savedState = savedStates.get(retryAgent.id)
    expect(savedState).toBeDefined()
    expect(savedState?.context.taskReceipts).toMatchObject({
      [submitted.taskId]: { status: 'failed' },
    })
    // Check execution checkpoint in separate storage
    const checkpoint = await persistence.getExecutionCheckpoint(retryAgent.id, submitted.taskId)
    expect(checkpoint).toBeDefined()

    let retryBrainCalls = 0
    let retryPrompt = ''
    const recoveredFetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        retryBrainCalls++
        const body = JSON.parse(String(init?.body)) as { prompt: string }
        retryPrompt = body.prompt
        return jsonResponse({ content: 'Recovered without replaying an action.' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const continuationRuntime = new PersistentAgentRuntime(persistence, new AgentExecutor({ fetcher: recoveredFetcher }))
    continuationRuntime.registerAgentForMission('mission-1', retryAgent)
    await continuationRuntime.startAgent(retryAgent.id, 'mission-1')
    const continuationTask = await continuationRuntime.submitTask(retryAgent.id, task('next-safe-task'))
    await expect(continuationRuntime.executeTask(retryAgent.id, continuationTask.taskId))
      .resolves.toMatchObject({
        status: 'completed',
        result: expect.objectContaining({ output: expect.stringContaining('Recovered without replaying an action.') }),
      })

    const restartedRuntime = new PersistentAgentRuntime(persistence, new AgentExecutor({ fetcher: recoveredFetcher }))
    restartedRuntime.registerAgentForMission('mission-1', retryAgent)
    await restartedRuntime.startAgent(retryAgent.id, 'mission-1')
    const restoredTask = await restartedRuntime.submitTask(retryAgent.id, task('retry-safe-checkpoint'))
    const guidance = 'Use existing receipts and return the required artifacts without repeating actions.'
    const result = await restartedRuntime.executeTask(retryAgent.id, restoredTask.taskId, false, 0, guidance)

    expect(result.result).toMatchObject({
      output: expect.stringContaining('Recovered without replaying an action.'),
    })
    expect(retryPrompt).toContain(`Retry guidance for this resumed task:\n${guidance}`)
    expect(firstAttemptBrainCalls).toBe(4)
    expect(retryBrainCalls).toBe(2)
  })

  it('recovers a completed delegated child when the parent checkpoint still has a pending delegation', async () => {
    jest.setTimeout(60_000)
    const savedStates = new Map<string, {
      agentId: string
      tenantId: string
      missionId: string
      status: string
      context: Record<string, unknown>
      artifacts: string[]
      createdAt: Date
      updatedAt: Date
    }>()
    const executionCheckpoints = new Map<string, ArtifactsCheckpoint>()
    const persistence = {
      ready: async () => undefined,
      getAgentState: async (agentId: string) => savedStates.get(agentId),
      saveAgentState: async (state: {
        agentId: string
        tenantId: string
        missionId: string
        status: string
        context: Record<string, unknown>
        artifacts: string[]
        createdAt: Date
        updatedAt: Date
      }) => { savedStates.set(state.agentId, structuredClone(state)) },
      queryDocuments: async () => ({ documents: [] }),
      saveExecutionCheckpoint: async (checkpoint: ArtifactsCheckpoint) => {
        executionCheckpoints.set(`${checkpoint.agentId}:${checkpoint.taskId}`, structuredClone(checkpoint))
      },
      getExecutionCheckpoint: async (agentId: string, taskId: string) => {
        return executionCheckpoints.get(`${agentId}:${taskId}`)
      },
      deleteExecutionCheckpoint: async (agentId: string, taskId: string) => {
        executionCheckpoints.delete(`${agentId}:${taskId}`)
      },
    } as unknown as ArtifactsService
    const parent = { ...definition, id: 'persistent-parent' }
    const delegationArgs = { goal: 'Find two relevant sources', role: 'researcher' }
    const delegationAction = JSON.stringify({ tool: '__delegate', args: delegationArgs })
    const delegationSignature = `__delegate:${JSON.stringify(delegationArgs)}`
    let parentTurns = 0
    let childBrainCalls = 0
    const firstFetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (!url.endsWith('/api/brain/complete')) throw new Error(`Unexpected request: ${url}`)
      const body = JSON.parse(String(init?.body)) as { systemPrompt: string }
      if (body.systemPrompt.includes('ROOT_AGENT')) {
        parentTurns++
        return parentTurns === 1
          ? jsonResponse({ content: delegationAction })
          : jsonResponse({ error: 'Parent Brain temporarily unavailable' }, 503)
      }
      childBrainCalls++
      return jsonResponse({ content: 'The child completed its research.' })
    }
    const firstRuntime = new PersistentAgentRuntime(persistence, new AgentExecutor({ fetcher: firstFetcher }))
    firstRuntime.registerAgentForMission('mission-1', parent)
    await firstRuntime.startAgent(parent.id, 'mission-1')
    const submitted = await firstRuntime.submitTask(parent.id, task('parent-delegation-resume'))

    await expect(firstRuntime.executeTask(parent.id, submitted.taskId)).rejects.toThrow('Brain request failed (503)')
    expect(childBrainCalls).toBe(1)
    const parentState = savedStates.get(parent.id)
    expect(parentState).toBeDefined()
    const parentCheckpoint = await persistence.getExecutionCheckpoint(parent.id, submitted.taskId)
    expect(parentCheckpoint).toBeDefined()
    const childStates = Array.from(savedStates.values()).filter((state) => state.agentId !== parent.id)
    expect(childStates).toHaveLength(1)
    const childReceipts = childStates[0].context.taskReceipts as Record<string, { status?: string }>
    expect(Object.values(childReceipts)).toContainEqual(expect.objectContaining({ status: 'completed' }))

    if (!parentState || !parentCheckpoint) throw new Error('Expected a persisted parent execution checkpoint')
    // Update the checkpoint in separate storage
    await persistence.saveExecutionCheckpoint({
      ...parentCheckpoint,
      history: [
        parentCheckpoint.history[0],
        { role: 'assistant', content: delegationAction },
      ],
      lastAction: delegationSignature,
      pendingAction: delegationSignature,
    })

    const recoveredFetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (!url.endsWith('/api/brain/complete')) throw new Error(`Unexpected request: ${url}`)
      const body = JSON.parse(String(init?.body)) as { systemPrompt: string }
      if (!body.systemPrompt.includes('ROOT_AGENT')) {
        throw new Error('A completed delegated child must not execute again')
      }
      return jsonResponse({ content: 'Parent resumed after child recovery.' })
    }
    const restartedRuntime = new PersistentAgentRuntime(persistence, new AgentExecutor({ fetcher: recoveredFetcher }))
    restartedRuntime.registerAgentForMission('mission-1', parent)
    await restartedRuntime.startAgent(parent.id, 'mission-1')
    const restoredTask = await restartedRuntime.submitTask(parent.id, task('parent-delegation-resume'))
    const result = await restartedRuntime.executeTask(parent.id, restoredTask.taskId)

    expect(result.result).toMatchObject({
      output: expect.stringContaining('Parent resumed after child recovery.'),
    })
    expect(childBrainCalls).toBe(1)
  })

  it('compacts verbose receipt reconciliation metadata so a checkpoint stays under the storage limit', async () => {
    // Each receipt carries a full reconciliation object (provider, lookupOutcome
    // up to 500 chars, notes, lookupStatus, etc.). Across many failed task
    // retries those grow without bound and previously pushed the saved
    // checkpoint past the byte limit, failing the task with "too large to
    // store". The persisted form must keep only the durable fields a resumed
    // run consumes (provider/outcomeKnown/providerRequestId) while still
    // preserving the action identity and outcome.
    const bigOutcome = 'x'.repeat(480)
    const receipts = Array.from({ length: 40 }, (_, i) => ({
      toolId: `tool-${i}`,
      isError: false,
      content: `Action ${i} result`,
      outcome: 'success' as const,
      actionKey: createHash('sha256').update(`key-${i}`).digest('hex'),
      providerRequestId: `req-${i}`,
      reconciliation: {
        provider: 'vendor',
        providerRequestId: `req-${i}`,
        lookupAttempted: true,
        lookupStatus: '200',
        lookupOutcome: bigOutcome,
        outcomeKnown: true,
        note: `A verbose note for action ${i} that is not needed at resume time.`,
      },
      binding: { operation: `op-${i}`, providerRequestId: `req-${i}` },
    }))
    const checkpoint: ExecutorCheckpoint = {
      version: 2,
      history: [
        { role: 'user', content: 'Do the work.' },
        { role: 'assistant', content: '{"tool":"__list_tools","args":{}}' },
        { role: 'user', content: 'Action result: catalog' },
      ],
      tokensUsed: 100,
      toolCalls: 40,
      brainCalls: 40,
      completionTokensReserved: 16_384,
      delegations: 0,
      lastAction: 'tool-39',
      repeatedActionCount: 0,
      actionReceipts: receipts,
    }
    let saved: ExecutorCheckpoint | undefined
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        return jsonResponse({ content: 'Done.' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      resumeCheckpoint: checkpoint,
      saveCheckpoint: async (value) => { saved = value },
    })

    expect(saved).toBeDefined()
    const serialized = JSON.stringify(saved)
    // The raw receipts alone were well over half a megabyte before compaction.
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThan(200 * 1024)
    // Durable fields survive the compaction.
    expect(saved!.actionReceipts).toHaveLength(40)
    const persistedReceipt = (saved!.actionReceipts as Array<{
      toolId: string
      outcome: string
      providerRequestId?: string
      actionKey?: string
      reconciliation?: Record<string, unknown>
      binding?: Record<string, unknown>
    }>)[0]
    expect(persistedReceipt).toMatchObject({
      toolId: 'tool-0',
      outcome: 'success',
      providerRequestId: 'req-0',
      actionKey: expect.any(String),
    })
    expect(persistedReceipt.reconciliation).toMatchObject({
      provider: 'vendor',
      outcomeKnown: true,
      providerRequestId: 'req-0',
    })
    // Transient verbose metadata is dropped.
    expect(persistedReceipt.reconciliation).not.toHaveProperty('lookupOutcome')
    expect(persistedReceipt.reconciliation).not.toHaveProperty('lookupStatus')
    expect(persistedReceipt.reconciliation).not.toHaveProperty('lookupAttempted')
    expect(persistedReceipt.reconciliation).not.toHaveProperty('note')
    // `binding` is trimmed to the durable fields only (operation/providerRequestId);
    // the verbose transient fields are gone.
    expect(persistedReceipt.binding).toMatchObject({ operation: 'op-0', providerRequestId: 'req-0' })
    expect(persistedReceipt.binding).not.toHaveProperty('lookupOutcome')
    expect(result.actionReceipts.at(-1)).toMatchObject({ toolId: 'tool-39', outcome: 'success' })
  })
})

  it('compacts a single oversized Brain request message under the service limit while preserving goal and latest context', async () => {
    let brainRequest = ''
    const goal = 'Mission goal: deliver the final report with citations.'
    const latestUserReply = 'Latest user reply: approved to continue with option B.'
    const latestReceipt = 'Action result: {"receiptId":"r-123","status":"stored","bytes":42}'
    const credentialQuestion = 'System feedback: __ASK_USER__{"question":"Provide API key","credentialRequest":{"key":"api_key"}}'
    const hugeHistory = [
      { role: 'user' as const, content: `${goal}\n\n${'context '.repeat(120_000)}` },
      { role: 'assistant' as const, content: `Working...\n${'assistant-history '.repeat(30_000)}` },
      { role: 'user' as const, content: `Old feedback ${'middle '.repeat(30_000)}` },
      { role: 'assistant' as const, content: `Previous reply ${'tail-a '.repeat(10_000)}` },
      { role: 'user' as const, content: credentialQuestion },
      { role: 'user' as const, content: latestReceipt },
      { role: 'user' as const, content: latestUserReply },
    ]
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        brainRequest = String(init?.body)
        return jsonResponse({ content: 'Done.' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      resumeCheckpoint: {
        version: 2,
        history: hugeHistory,
        tokensUsed: 0,
        toolCalls: 0,
        brainCalls: 0,
        completionTokensReserved: 0,
        delegations: 0,
        lastAction: '',
        repeatedActionCount: 0,
        actionReceipts: [],
      },
    })

    const request = JSON.parse(brainRequest) as { prompt: string }
    expect(result.output).toBe('Done.')
    expect(Buffer.byteLength(brainRequest, 'utf8')).toBeLessThanOrEqual(192 * 1024)
    expect(request.prompt).toContain('Mission goal: deliver the final report')
    expect(request.prompt).toContain(latestUserReply)
    expect(request.prompt).toContain('"receiptId":"r-123"')
    expect(request.prompt).toContain('__ASK_USER__')
    expect(request.prompt).toMatch(/truncated|compacted|omitted/)
  })

  it('drops old failure feedback before truncating the task or recent action evidence', async () => {
      const { compactBrainRequest } = await import('../src/services/agent-executor/requestCompaction')
      const goal = `GOAL: ${'important user context '.repeat(400)}`
      const latest = 'Action result: {"executionId":"safe-result","status":"complete"}'
      const history = [
        { role: 'user' as const, content: goal },
        ...Array.from({ length: 60 }, (_, i) => ({
          role: 'user' as const, content: `Brain could not complete this turn: old failure ${i} ${'x'.repeat(500)}`,
        })),
        { role: 'user' as const, content: latest },
      ]
      const result = compactBrainRequest({ systemPrompt: 'Keep user input.', history, base: {}, maxBytes: 15_000 })
      const prompt = (JSON.parse(result.requestBody) as { prompt: string }).prompt
      expect(Buffer.byteLength(result.requestBody)).toBeLessThanOrEqual(15_000)
      expect(prompt).toContain(goal)
      expect(prompt).toContain(latest)
      expect(prompt).not.toContain('old failure 0')
      expect(history).toHaveLength(62)
  })

  it('compacts oversized system prompt plus large history under the service limit', async () => {
    let brainRequest = ''
    const largeSystem = `SYSTEM ${'policy '.repeat(120_000)} KEEP-TAIL`
    const largeHistory = [
      { role: 'user' as const, content: `GOAL: keep this intent ${'ctx '.repeat(80_000)}` },
      { role: 'assistant' as const, content: `analysis ${'a '.repeat(40_000)}` },
      { role: 'user' as const, content: `Action result: ${'r '.repeat(40_000)} FINAL-RECEIPT` },
      { role: 'user' as const, content: 'LATEST: user confirmed values' },
    ]
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        brainRequest = String(init?.body)
        return jsonResponse({ content: 'Compacted OK' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, systemPrompt: largeSystem },
      task() as AgentTask,
      {
        missionId: 'mission-1',
        delegationDepth: 0,
        resumeCheckpoint: {
          version: 2,
          history: largeHistory,
          tokensUsed: 0, toolCalls: 0, brainCalls: 0, completionTokensReserved: 0, delegations: 0, lastAction: '', repeatedActionCount: 0, actionReceipts: [],
        },
      },
    )
    const request = JSON.parse(brainRequest) as { prompt: string; systemPrompt: string }
    expect(result.output).toBe('Compacted OK')
    expect(Buffer.byteLength(brainRequest, 'utf8')).toBeLessThanOrEqual(192 * 1024)
    expect(request.prompt).toContain('GOAL: keep this intent')
    expect(request.prompt).toContain('LATEST: user confirmed values')
    expect(request.prompt).toContain('Action result:')
    expect(request.systemPrompt.length).toBeGreaterThan(0)
  })

  it('fails with a specific irreducible Brain request error when preserved context cannot fit', async () => {
    const { compactBrainRequest, BrainRequestIrreducibleError } = await import('../src/services/agent-executor/requestCompaction')
    const oversizedGoal = `GOAL ${'g'.repeat(10_000)}`
    expect(() => compactBrainRequest({
      systemPrompt: 's'.repeat(10_000),
      history: [{ role: 'user', content: oversizedGoal }],
      base: { options: { optimizeFor: 'accuracy' }, metadata: 'm'.repeat(10_000) },
      maxBytes: 256,
    })).toThrow(BrainRequestIrreducibleError)
    try {
      compactBrainRequest({
        systemPrompt: 's'.repeat(10_000),
        history: [{ role: 'user', content: oversizedGoal }],
        base: { options: { optimizeFor: 'accuracy' }, metadata: 'm'.repeat(10_000) },
        maxBytes: 256,
      })
    } catch (error) {
      expect(error).toMatchObject({
        name: 'BrainRequestIrreducibleError',
        code: 'BRAIN_REQUEST_IRREDUCIBLE',
        irreducible: expect.objectContaining({
          limitBytes: 256,
          requestBytes: expect.any(Number),
          systemPromptBytes: expect.any(Number),
          transcriptBytes: expect.any(Number),
          preservedMessageIndexes: expect.any(Array),
        }),
      })
      expect((error as Error).message).toMatch(/irreducible preserved context/i)
    }
});
