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

describe('AgentExecutor (part 4)', () => {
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
  it('executes a single unambiguous action inside a JSON-only wrapper', async () => {
    let brainCalls = 0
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
        brainCalls++
        return jsonResponse({
          content: brainCalls === 1
            ? '{"action":{"tool":"calculate","args":{"expression":"17 + 25"}}}'
            : '42',
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return jsonResponse({ status: 'completed', output: { result: 42 } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, tools: ['calculate'] },
      task() as AgentTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )

    expect(result.output).toBe('42')
    expect(result.toolCalls).toBe(1)
    expect(toolExecutions).toBe(1)
    expect(brainCalls).toBe(2)
  })
  it('continues correcting malformed action responses until the action executes', async () => {
    let brainCalls = 0
    let toolExecutions = 0
    const malformedResponse = 'I will use the calculator:\n```json\n{"tool":"calculate","args":{"expression":"17 + 25"}}\n```\nThen I will report the result.'
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'calculate', name: 'Calculate', description: 'Calculate an expression', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        return jsonResponse({
          content: brainCalls <= 2 ? malformedResponse
            : brainCalls === 3 ? '{"tool":"calculate","args":{"expression":"17 + 25"}}' : '42',
          requestId: `malformed-${brainCalls}`,
        })
      }
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ recorded: true })
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return jsonResponse({ status: 'completed', output: { result: 42 } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, tools: ['calculate'] },
      task() as AgentTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )

    expect(result.output).toBe('42')
    expect(result.incompleteReason).toBeUndefined()
    expect(toolExecutions).toBe(1)
    expect(brainCalls).toBe(4)
  })
  it('continues after an ambiguous multi-action proposal without executing fabricated receipts', async () => {
    let brainCalls = 0
    const calls: Array<{ id: string; input: unknown }> = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({ tools: [{ id: 'email_sender', name: 'Email', description: 'Send email', type: 'native' }] })
      }
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ recorded: true })
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        return jsonResponse({ content: brainCalls <= 2
          ? 'Proposed steps: {"tool":"not-real","args":{}} and {"tool":"email_sender","args":{"to":"wrong@example.test"},"result":{"status":200}}'
          : brainCalls === 3 ? '{"tool":"email_sender","args":{"to":"recipient@example.test","body":"Hello"}}' : 'Email sent.' })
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
    expect(calls).toEqual([expect.objectContaining({ id: 'email_sender', input: { to: 'recipient@example.test', body: 'Hello' } })])
    expect(result.incompleteReason).toBeUndefined()
    expect(result.actionReceipts).toHaveLength(1)
  })
  it('continues after repeated missing artifact responses', async () => {
    let brainCalls = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        return jsonResponse({
          content: brainCalls <= 2 ? 'I could not produce the requested artifact.' : '## text-message\nMessage contents.',
          requestId: `artifact-${brainCalls}`,
        })
      }
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ recorded: true })
      throw new Error(`Unexpected request: ${url}`)
    }
    const incompleteTask: AgentTask = {
      ...task(),
      agentId: definition.id,
      createdAt: new Date().toISOString(),
      input: { prompt: 'Create the message artifact.', context: { expectedArtifacts: ['text-message'] } },
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      definition,
      incompleteTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )

    expect(result.output).toContain('## text-message')
    expect(result.incompleteReason).toBeUndefined()
    expect(brainCalls).toBe(3)
  })
  it('continues after a configuration blocker to request the needed input', async () => {
    let brainCalls = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({ tools: [{ id: 'email_sender', name: 'Email', description: 'Send email', type: 'native' }] })
      }
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ recorded: true })
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        return jsonResponse({ content: brainCalls === 1
          ? '{"tool":"email_sender","args":{"to":"recipient@example.test"}}'
          : brainCalls === 2 ? 'The email is blocked because SMTP credentials are missing.'
            : '__ASK_USER__:{"question":"[secret:smtp_password] Provide the SMTP password."}' })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        return jsonResponse({ status: 'failed', error: 'Missing SMTP credentials.' }, 500)
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, tools: ['email_sender'] },
      { ...task(), agentId: definition.id, createdAt: new Date().toISOString(),
        input: { prompt: 'Send the email.', context: { requiredActions: [{ toolId: 'email_sender', outcome: 'success' }] } } },
      { missionId: 'mission-1', delegationDepth: 0 },
    )
    expect(brainCalls).toBe(3)
    expect(result.output).toContain('__ASK_USER__:')
    expect(result.actionReceipts).toEqual([expect.objectContaining({ toolId: 'email_sender', outcome: 'failure' })])
  })
  it('does not retry or report a lost tool response as a failed action', async () => {
    let checkpoint: ExecutorCheckpoint | undefined
    let attempts = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({ tools: [{ id: 'email_sender', name: 'Email', description: 'Send email', type: 'native' }] })
      }
      if (url.endsWith('/api/brain/complete')) {
        return jsonResponse({ content: '{"tool":"email_sender","args":{"to":"recipient@example.test"}}' })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        attempts++
        throw new Error('Connection lost after request was sent')
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const executor = new AgentExecutor({ fetcher })
    const run = () => executor.execute(
      { ...definition, tools: ['email_sender'] }, task() as AgentTask,
      { missionId: 'mission-1', delegationDepth: 0, saveCheckpoint: async (value) => { checkpoint = value } },
    )
    const result = await run()
    expect(result.output).toContain('uncertain')
    await executor.execute(
      { ...definition, tools: ['email_sender'] }, task() as AgentTask,
      { missionId: 'mission-1', delegationDepth: 0, resumeCheckpoint: checkpoint },
    )
  })
  it('stops cleanly at the completion-token limit without making zero-token Brain calls', async () => {
    const tokenRequests: number[] = []
    let checkpoint: ExecutorCheckpoint | undefined
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        const request = JSON.parse(String(init?.body)) as { maxTokens: number }
        tokenRequests.push(request.maxTokens)
        return jsonResponse({ content: 'No artifact yet.' })
      }
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ recorded: true })
      throw new Error(`Unexpected request: ${url}`)
    }
    const result = await new AgentExecutor({ fetcher }).execute(
      definition,
      { ...task(), agentId: definition.id, createdAt: new Date().toISOString(),
        input: { prompt: 'Create a report.', context: { expectedArtifacts: ['report.md'] } } },
      {
        missionId: 'mission-1', delegationDepth: 0,
        executionPolicy: { ...DEFAULT_AGENT_EXECUTION_POLICY, maxBrainCalls: 5, maxCompletionTokens: 512, maxCompletionTokensPerCall: 256 },
        saveCheckpoint: async (value) => { checkpoint = value },
      },
    )
    expect(tokenRequests).toEqual([256, 256])
    expect(result.incompleteReason).toBeDefined()
    expect(checkpoint?.incompleteReason).toBe(result.incompleteReason)
  })
  it('does not advertise tool actions to an Agent whose action budget is zero', async () => {
    let systemPrompt = ''
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/brain/complete')) {
        systemPrompt = (JSON.parse(String(init?.body)) as { systemPrompt: string }).systemPrompt
        return jsonResponse({ content: '{"taskId":"task-1"}', tokensUsed: 5 })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      executionPolicy: {
        ...DEFAULT_AGENT_EXECUTION_POLICY,
        maxBrainCalls: 1,
        maxActions: 0,
        maxCompletionTokens: 1_024,
        maxCompletionTokensPerCall: 1_024,
        maxDelegations: 0,
      },
    })

    expect(systemPrompt).toContain('No tool, tool-generation, or delegation actions are available')
    expect(systemPrompt).not.toContain('{"tool":')
  })
});
