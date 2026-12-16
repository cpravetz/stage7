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

describe('AgentExecutor (part 2)', () => {
  jest.setTimeout(60_000)
  it.each([
    ['raw JSON', '{"tool":"calculate","args":{"expression":"17 + 25"}}\n\nThe result is 42. I have completed the task.'],
    ['a leading JSON code fence', '```json\n{"tool":"calculate","args":{"expression":"17 + 25"}}\n```\nThe result is 42. I have completed the task.'],
  ])('executes a single leading %s action and ignores trailing narration', async (_format, firstResponse) => {
    const brainResponses = [firstResponse, '42']
    const prompts: string[] = []
    const complaints: Array<{ requestId: string; reason: string; missionId: string }> = []
    let toolExecutions = 0
    let optimizeFor = ''
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'calculate', name: 'Calculate', description: 'Calculate an expression', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complaint')) {
        complaints.push(JSON.parse(String(init?.body)) as { requestId: string; reason: string; missionId: string })
        return jsonResponse({ recorded: true })
      }
      if (url.endsWith('/api/brain/complete')) {
        const request = JSON.parse(String(init?.body)) as {
          prompt: string
          options?: { optimizeFor?: string }
        }
        prompts.push(request.prompt)
        optimizeFor = request.options?.optimizeFor || ''
        const content = brainResponses.shift()
        if (!content) throw new Error('Unexpected additional Brain request')
        return jsonResponse({ content, requestId: `brain-request-${prompts.length}`, tokensUsed: 5 })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return jsonResponse({ status: 'completed', output: { result: 42 } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, tools: ['calculate'], toolPolicy: { mode: 'allowlist' } },
      task() as AgentTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )

    expect(result.output).toBe('42')
    expect(result.toolCalls).toBe(1)
    expect(result.actionReceipts).toEqual([
      expect.objectContaining({
        toolId: 'calculate',
        isError: false,
        content: '{"result":42}',
        outcome: 'success',
        actionKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    ])
    expect(toolExecutions).toBe(1)
    expect(prompts[1]).toContain('Only the leading action object was considered')
    expect(prompts[1]).not.toContain('I have completed the task.')
    expect(optimizeFor).toBe('accuracy')
    expect(complaints).toEqual([expect.objectContaining({
      requestId: 'brain-request-1',
      missionId: 'mission-1',
      reason: expect.stringContaining('trailing narration'),
    })])
  })
  it.each([
    '__ASK_USER__:Please write the research brief for this task.',
    '__ASK_USER__:{"question":"Please create the research brief for this task."}',
    '{"tool":"ask_user","args":{"question":"Please draft the research brief for this task."}}',
  ])('redirects requests for the user to produce an assigned deliverable', async (firstResponse) => {
    let turn = 0
    const prompts: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        prompts.push(String((JSON.parse(String(init?.body)) as { prompt: string }).prompt))
        return jsonResponse({ content: turn++ === 0 ? firstResponse : '## brief.txt\n## Findings\nResearch findings.' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const result = await new AgentExecutor({ fetcher }).execute(definition, {
      ...task(), agentId: definition.id, createdAt: new Date().toISOString(),
      input: { prompt: 'Research and write a brief.', context: { expectedArtifacts: ['brief.txt'] } },
    } as AgentTask, { missionId: 'mission-1', delegationDepth: 0 })
    expect(result.output).toBe('## brief.txt\n## Findings\nResearch findings.')
    expect(prompts[1]).toContain('Do not ask the user to create the assigned deliverable')
  })
  it.each([
    [
      'a fenced JSON action embedded in prose',
      'I will use the calculator:\n```json\n{"tool":"calculate","args":{"expression":"17 + 25"}}\n```\nThen I will report the result.',
    ],
    [
      'a nested action object embedded in prose',
      'The calculation request is {"product":{"tool":"calculate","args":{"expression":"17 + 25"}}}.',
    ],
    [
      'an alternative tool-use schema',
      '```json\n{"action":"tool_use","toolId":"calculate","parameters":{"expression":"17 + 25"}}\n```',
    ],
  ])('corrects %s instead of executing or returning it as a completed task', async (_description, malformedResponse) => {
    const brainResponses = [
      malformedResponse,
      '{"tool":"calculate","args":{"expression":"17 + 25"}}',
      '42',
    ]
    const prompts: string[] = []
    let toolExecutions = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'calculate', name: 'Calculate', description: 'Calculate an expression', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ recorded: true })
      if (url.endsWith('/api/brain/complete')) {
        const request = JSON.parse(String(init?.body)) as { prompt: string }
        prompts.push(request.prompt)
        const content = brainResponses.shift()
        if (!content) throw new Error('Unexpected additional Brain request')
        return jsonResponse({ content, tokensUsed: 5 })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return jsonResponse({ status: 'completed', output: { result: 42 } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, tools: ['calculate'], toolPolicy: { mode: 'allowlist' } },
      task() as AgentTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )

    expect(result.output).toBe('42')
    expect(result.toolCalls).toBe(1)
    expect(toolExecutions).toBe(1)
    expect(prompts[1]).toContain('was not executed')
  })
  it('executes required tool actions before accepting an otherwise complete answer', async () => {
    const prompts: string[] = []
    const complaints: Array<{ requestId: string; reason: string; missionId: string }> = []
    let brainTurn = 0
    let toolExecutions = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'calculate', name: 'Calculate', description: 'Calculate an expression', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complaint')) {
        complaints.push(JSON.parse(String(init?.body)) as { requestId: string; reason: string; missionId: string })
        return jsonResponse({ recorded: true })
      }
      if (url.endsWith('/api/brain/complete')) {
        const body = JSON.parse(String(init?.body)) as { prompt: string; systemPrompt: string }
        prompts.push(`${body.systemPrompt}\n${body.prompt}`)
        brainTurn++
        return jsonResponse({
          content: [
            '## answer\n4',
            '{"tool":"calculate","args":{"expression":"2+2"}}',
            '## answer\n4',
          ][brainTurn - 1],
          requestId: `required-action-${brainTurn}`,
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return jsonResponse({ status: 'completed', output: { result: 4 } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const requiredTask: AgentTask = {
      ...task(),
      agentId: definition.id,
      createdAt: new Date().toISOString(),
      input: {
        prompt: 'Calculate 2 + 2 using the calculate tool.',
        context: {
          expectedArtifacts: ['answer'],
          requiredActions: [{ toolId: 'calculate', outcome: 'success' }],
        },
      },
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, tools: ['calculate'], toolPolicy: { mode: 'allowlist' } },
      requiredTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )

    expect(result.output).toBe('## answer\n4')
    expect(result.actionReceipts).toEqual([
      expect.objectContaining({
        toolId: 'calculate',
        isError: false,
        content: '{"result":4}',
        outcome: 'success',
        actionKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    ])
    expect(toolExecutions).toBe(1)
    expect(prompts[0]).toContain('Required completed steps before finishing')
    expect(prompts[1]).toContain('Still required: ')
    expect(complaints).toEqual([
      expect.objectContaining({
        requestId: 'required-action-1',
        reason: expect.stringContaining('missing required action receipt'),

      }),
    ])
  })
  it('uses a matching email tool with task inputs and records its actual result', async () => {
    let brainCalls = 0
    let systemPrompt = ''
    const calls: Array<{ id: string; input: unknown }> = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({ tools: [{ id: 'email_sender', name: 'Email', description: 'Send email', type: 'native' }] })
      }
      if (url.endsWith('/api/brain/complete')) {
        const body = JSON.parse(String(init?.body)) as { systemPrompt: string }
        systemPrompt = body.systemPrompt
        brainCalls++
        return jsonResponse({ content: brainCalls === 1
          ? '{"tool":"email_sender","args":{"to":"recipient@example.test","body":"Hello"}}'
          : 'Email sent.' })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        calls.push(JSON.parse(String(init?.body)) as { id: string; input: unknown })
        return jsonResponse({ status: 'completed', output: { id: 'receipt-1' } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, tools: ['email_sender'] },
      { ...task(), agentId: definition.id, createdAt: new Date().toISOString(),
        input: { prompt: 'Email Hello to recipient@example.test.', context: { requiresExternalAction: true } } },
      { missionId: 'mission-1', delegationDepth: 0 },
    )
    expect(systemPrompt).toContain('call the matching tool with the task inputs')
    expect(calls).toEqual([expect.objectContaining({ id: 'email_sender', input: { to: 'recipient@example.test', body: 'Hello' } })])
    expect(result.incompleteReason).toBeUndefined()
    expect(result.actionReceipts).toEqual([expect.objectContaining({ toolId: 'email_sender', outcome: 'success' })])
  })
  it('requires a real external-action record instead of accepting delivery narration', async () => {

    const prompts: string[] = []
    let brainTurn = 0
    let toolExecutions = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'send_message', name: 'Send Message', description: 'Deliver a message', type: 'native' }],
        })
      }
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ recorded: true })
      if (url.endsWith('/api/brain/complete')) {
        const body = JSON.parse(String(init?.body)) as { prompt: string; systemPrompt: string }
        prompts.push(`${body.systemPrompt}\n${body.prompt}`)
        brainTurn++
        return jsonResponse({
          content: [
            'The message has been sent.',
            '{"tool":"send_message","args":{"to":"+15555550123","message":"Hello"}}',
            'The message was delivered.',
          ][brainTurn - 1],
          requestId: `external-action-${brainTurn}`,
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return jsonResponse({ status: 'completed', output: { messageId: 'message-1', status: 'sent' } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const deliveryTask: AgentTask = {
      ...task(),
      agentId: definition.id,
      createdAt: new Date().toISOString(),
      input: {
        prompt: 'Send the requested text message.',
        context: { requiresExternalAction: true },
      },
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, tools: ['send_message'], toolPolicy: { mode: 'allowlist' } },
      deliveryTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )

    expect(result.output).toBe('The message was delivered.')
    expect(toolExecutions).toBe(1)
    expect(result.actionReceipts).toEqual([
      expect.objectContaining({ toolId: 'send_message', outcome: 'success' }),
    ])
    expect(prompts[0]).toContain('This task requires an actual external operation')
    expect(prompts[1]).toContain('A verified external operation has not been performed')
    expect(prompts.join('\n')).not.toContain('__external_action__')
  })
  it('searches tool schemas and ranks the general email sender over a sync connector', async () => {
    let brainTurn = 0
    let executedTool: Record<string, unknown> | undefined
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [
            {
              id: 'career-gmail-sync',
              name: 'Career Gmail Sync',
              description: 'Synchronize career account contacts and messages.',
              type: 'native',
              inputSchema: { type: 'object', properties: { endpointUrl: { type: 'string' }, accountId: { type: 'string' } } },
            },
            {
              id: 'email_sender',
              name: 'Email Sender',
              description: 'Send emails via SMTP.',
              type: 'native',
              manifest: { capabilities: ['email.send'] },
              inputSchema: {
                type: 'object',
                properties: {
                  to: { type: 'string' },
                  subject: { type: 'string' },
                  text: { type: 'string' },
                },
              },
              configSchema: {
                type: 'object',
                properties: {
                  smtp_host: { type: 'string' },
                  smtp_user: { type: 'string' },
                  smtp_pass: { type: 'string' },
                },
              },
            },
          ],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        brainTurn++
        return jsonResponse({
          content: [
            '{"tool":"__list_tools","args":{"query":"send email to subject body smtp"}}',
            '{"tool":"email_sender","args":{"to":"chris@pravetz.net","subject":"Watson, come here.","text":"Watson, come here."}}',
            'Email delivery was confirmed.',
          ][brainTurn - 1],
          requestId: `schema-search-${brainTurn}`,
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        executedTool = JSON.parse(String(init?.body)) as Record<string, unknown>
        return jsonResponse({ status: 'completed', output: { success: true, messageId: 'message-2' } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const deliveryTask: AgentTask = {
      ...task(),
      agentId: definition.id,
      createdAt: new Date().toISOString(),
      input: {
        prompt: 'Send this exact email to chris@pravetz.net: Watson, come here.',
        context: { requiresExternalAction: true },
      },
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, deliveryTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toBe('Email delivery was confirmed.')
    expect(executedTool).toMatchObject({
      id: 'email_sender',
      input: {
        to: 'chris@pravetz.net',
        subject: 'Watson, come here.',
        text: 'Watson, come here.',
      },
    })
    const discoveryReceipt = result.actionReceipts?.find((receipt) => receipt.toolId === '__list_tools')
    const discoveredTools = JSON.parse(discoveryReceipt?.content || '[]') as Array<{
      id: string
      inputSchema: { properties?: Record<string, unknown> }
      configSchema: { properties?: Record<string, unknown> }
    }>
    expect(discoveredTools[0]?.id).toBe('email_sender')
    expect(discoveredTools[0]?.inputSchema.properties).toHaveProperty('to')
    expect(discoveredTools[0]?.configSchema.properties).toHaveProperty('smtp_host')
  })
});
