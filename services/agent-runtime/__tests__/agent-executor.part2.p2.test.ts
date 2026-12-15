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

describe('AgentExecutor: credentials, questions, delegation and budgets (part 2)', () => {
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
});
