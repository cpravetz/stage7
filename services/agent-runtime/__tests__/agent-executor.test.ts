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

describe('AgentExecutor', () => {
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
  it('detects semantically repeated actions while preserving exact effect identities', () => {
    const first = fingerprintAction({ tool: 'send_email', args: { recipient: 'a@example.com', subject: 'Hello' } })
    const second = fingerprintAction({ tool: 'send_email', args: { recipient: 'b@example.com', subject: 'Again' } })
    const exactRepeat = fingerprintAction({ tool: 'send_email', args: { recipient: 'a@example.com', subject: 'Hello' } })

    expect(first.actionKey).toBe(exactRepeat.actionKey)
    expect(first.actionKey).not.toBe(second.actionKey)
    expect(first.semanticSignature).toBe(second.semanticSignature)
  })
  it('restores version 3 checkpoints with canonical pending effects and taint metadata', () => {
    const checkpoint = parseAgentExecutionCheckpoint({
      version: 3,
      history: [{ role: 'user', content: 'Complete the task' }],
      tokensUsed: 1,
      toolCalls: 1,
      brainCalls: 1,
      completionTokensReserved: 1,
      delegations: 0,
      lastAction: '',
      repeatedActionCount: 0,
      tainted: true,
      taintReasons: ['Uncertain tool outcome'],
      pendingActionRequest: {
        tool: 'send_email',
        args: { recipient: 'a@example.com', subject: 'Hello' },
        effectId: 'b'.repeat(64),
      },
      effectLedger: [{
        effectId: 'b'.repeat(64),
        actionKey: 'b'.repeat(64),
        executionId: 'mission-1:mission-agent:b'.repeat(1),
        toolId: 'send_email',
        canonicalArgs: { recipient: 'a@example.com', subject: 'Hello' },
        status: 'approval_pending',
        updatedAt: '2026-11-29T00:00:00.000Z',
      }],
    })

    expect(checkpoint?.version).toBe(3)
    expect(checkpoint?.tainted).toBe(true)
    expect(checkpoint?.pendingActionRequest?.tool).toBe('send_email')
    expect(checkpoint?.effectLedger?.[0]?.status).toBe('approval_pending')
  })
  it('discards oversized transient receipt data while preserving action binding', () => {
    const checkpoint: ExecutorCheckpoint = {
      version: 2, history: [{ role: 'user', content: 'Send a message' }],
      tokensUsed: 0, toolCalls: 1, brainCalls: 1, completionTokensReserved: 0,
      delegations: 0, lastAction: '', repeatedActionCount: 0,
      actionReceipts: [{
        toolId: 'sms_sender', isError: false, outcome: 'success', content: '{}',
        actionKey: 'a'.repeat(64), outcomeKnown: true,
        binding: { operation: 'send_sms', recipients: ['+15555550100'], message: 'Hello', providerRequestId: 'msg-1' },
        transientData: 'x'.repeat(600_000),
      }],
    }
    const saved = compactCheckpointForStorage(checkpoint)
    expect(Buffer.byteLength(JSON.stringify(saved))).toBeLessThan(512 * 1024)
    expect(saved.actionReceipts?.[0]).not.toHaveProperty('transientData')
    expect(receiptMatchesRequiredAction(saved.actionReceipts![0], {
      toolId: 'sms_sender', outcome: 'success', recipient: '+15555550100', message: 'Hello',
    })).toBe(true)
  })
  it('bounds Brain request time and surfaces a recoverable task error', async () => {
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('request aborted')), { once: true })
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    await expect(new AgentExecutor({ fetcher, brainRequestTimeoutMs: 1_000 }).execute(
      definition,
      task() as AgentTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )).rejects.toThrow('Brain request timed out after 1000ms')
  })
  it('waits for the configured Brain completion deadline plus response grace', async () => {
    const previousDeadline = process.env.BRAIN_COMPLETION_DEADLINE_MS
    const previousAttemptTimeout = process.env.BRAIN_PROVIDER_ATTEMPT_TIMEOUT_MS
    let aborted = false
    jest.useFakeTimers()
    process.env.BRAIN_COMPLETION_DEADLINE_MS = '150000'
    process.env.BRAIN_PROVIDER_ATTEMPT_TIMEOUT_MS = '120000'
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true
            reject(new Error('request aborted'))
          }, { once: true })
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    try {
      const execution = new AgentExecutor({ fetcher }).execute(
        definition,
        task() as AgentTask,
        { missionId: 'mission-1', delegationDepth: 0 },
      )
      const timeoutAssertion = expect(execution).rejects.toThrow('Brain request timed out after 180000ms')
      await jest.advanceTimersByTimeAsync(120_000)
      expect(aborted).toBe(false)
      await jest.advanceTimersByTimeAsync(60_000)
      await timeoutAssertion
    } finally {
      jest.useRealTimers()
      if (previousDeadline === undefined) delete process.env.BRAIN_COMPLETION_DEADLINE_MS
      else process.env.BRAIN_COMPLETION_DEADLINE_MS = previousDeadline
      if (previousAttemptTimeout === undefined) delete process.env.BRAIN_PROVIDER_ATTEMPT_TIMEOUT_MS
      else process.env.BRAIN_PROVIDER_ATTEMPT_TIMEOUT_MS = previousAttemptTimeout
    }
  })
  it('complains about an empty Brain response and retries without treating it as task output', async () => {
    const prompts: string[] = []
    const complaints: Array<{ requestId: string; reason: string; missionId: string }> = []
    let brainCalls = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complaint')) {
        complaints.push(JSON.parse(String(init?.body)) as { requestId: string; reason: string; missionId: string })
        return jsonResponse({ recorded: true })
      }
      if (url.endsWith('/api/brain/complete')) {
        const request = JSON.parse(String(init?.body)) as { prompt: string }
        prompts.push(request.prompt)
        brainCalls++
        return jsonResponse({
          content: brainCalls === 1 ? '' : 'Recovered after the empty response.',
          requestId: `empty-response-${brainCalls}`,
          tokensUsed: 1,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      definition,
      task() as AgentTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )

    expect(result.output).toBe('Recovered after the empty response.')
    expect(result.brainCalls).toBe(2)
    expect(prompts[1]).toContain('Your previous Brain response was empty')
    expect(complaints).toEqual([
      expect.objectContaining({
        requestId: 'empty-response-1',
        missionId: 'mission-1',
        reason: expect.stringContaining('returned empty content'),
      }),
    ])
  })
  it('requires non-empty exact sections for expected deliverables before completing a task', async () => {
    const prompts: string[] = []
    const complaints: Array<{ requestId: string; reason: string; missionId: string }> = []
    let brainTurn = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complaint')) {
        complaints.push(JSON.parse(String(init?.body)) as { requestId: string; reason: string; missionId: string })
        return jsonResponse({ recorded: true })
      }
      if (url.endsWith('/api/brain/complete')) {
        const body = JSON.parse(String(init?.body)) as { prompt: string }
        prompts.push(body.prompt)
        brainTurn++
        return jsonResponse({
          content: brainTurn === 1
            ? 'The answer is 5.'
            : '## answer.json\n{"answer":4}',
          requestId: `brain-response-${brainTurn}`,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const expectedTask: AgentTask = {
      ...task(),
      agentId: definition.id,
      createdAt: new Date().toISOString(),
      input: { prompt: 'Calculate 2 + 2.', context: { expectedArtifacts: ['answer.json'] } },
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, expectedTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toBe('## answer.json\n{"answer":4}')
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('missing required deliverable section(s): ## answer.json')
    expect(complaints).toEqual([
      expect.objectContaining({
        requestId: 'brain-response-1',
        missionId: 'mission-1',
        reason: expect.stringContaining('omitted required artifact section'),
      }),
    ])
  })
  it('escalates each artifact correction instead of repeating the same request', async () => {
    const prompts: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ recorded: true })
      if (url.endsWith('/api/brain/complete')) {
        prompts.push((JSON.parse(String(init?.body)) as { prompt: string }).prompt)
        return jsonResponse({ content: 'I have finished the work.', requestId: `escalate-${prompts.length}` })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, {
      ...task(),
      agentId: definition.id,
      createdAt: new Date().toISOString(),
      input: { prompt: 'Build the landing page.', context: { expectedArtifacts: ['html_file', 'css_file'] } },
    } as AgentTask, { missionId: 'mission-1', delegationDepth: 0 })

    expect(result.incompleteReason).toContain('html_file')
    const corrections = prompts.slice(1)
    expect(corrections.length).toBeGreaterThanOrEqual(2)
    // Attempt 1 asks for the sections; the next attempt must use a different method.
    expect(corrections[0]).toContain('Attempt 1 of 3')
    expect(corrections[1]).toContain('Attempt 2 of 3')
    expect(corrections[1]).toContain('file_ops')
    expect(corrections[1]).toContain('index.html')
    expect(corrections[1]).toContain('styles.css')
    expect(corrections[1]).not.toBe(corrections[0])
  })
  it('renders structured artifact content instead of discarding it when the final answer is required in sections', async () => {
    let brainTurn = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ recorded: true })
      if (url.endsWith('/api/brain/complete')) {
        brainTurn++
        return jsonResponse({
          content: JSON.stringify({
            pricing_model: { tiers: [{ name: 'Starter', price: 19 }] },
            stripe_configuration: { mode: 'test', products: ['starter'] },
          }),
          requestId: `structured-${brainTurn}`,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, {
      ...task(),
      agentId: definition.id,
      createdAt: new Date().toISOString(),
      input: { prompt: 'Define pricing and Stripe setup.', context: { expectedArtifacts: ['pricing_model.md', 'stripe_configuration.md'] } },
    } as AgentTask, { missionId: 'mission-1', delegationDepth: 0 })

    expect(result.incompleteReason).toBeUndefined()
    expect(result.output).toContain('## pricing_model.md')
    expect(result.output).toContain('## stripe_configuration.md')
    expect(result.output).toContain('Starter')
  })
});
