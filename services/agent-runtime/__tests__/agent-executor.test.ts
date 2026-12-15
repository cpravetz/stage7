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

  it('records an actual allowlist denial when a task requires a denied action', async () => {
    const calls: string[] = []
    let brainTurn = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [
            { id: 'allowed-tool', name: 'Allowed Tool', description: 'Allowed', type: 'code' },
            { id: 'blocked-tool', name: 'Blocked Tool', description: 'Blocked', type: 'code' },
          ],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        brainTurn++
        return jsonResponse({
          content: brainTurn === 1
            ? '{"tool":"blocked-tool","args":{}}'
            : '## denial\nThe policy denied blocked-tool.',
        })
      }
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ recorded: true })
      throw new Error(`Unexpected request: ${url}`)
    }
    const restrictedTask: AgentTask = {
      ...task(),
      agentId: definition.id,
      createdAt: new Date().toISOString(),
      input: {
        prompt: 'Attempt blocked-tool and report the verified denial.',
        context: {
          expectedArtifacts: ['denial'],
          requiredActions: [{ toolId: 'blocked-tool', outcome: 'denied' }],
        },
      },
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, tools: ['allowed-tool'], toolPolicy: { mode: 'allowlist' } },
      restrictedTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )

    expect(result.output).toBe('## denial\nThe policy denied blocked-tool.')
    expect(result.actionReceipts).toEqual([
      expect.objectContaining({
        toolId: 'blocked-tool',
        isError: true,
        content: "Tool 'blocked-tool' is not in this Agent's allowed tool set.",
        outcome: 'denied',
        actionKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    ])
    expect(calls.some((url) => url.endsWith('/api/tool-executor/tools/execute'))).toBe(false)
  })

  it('requires an expected tool error and its successful repair to be observed', async () => {
    let brainTurn = 0
    let toolExecutions = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'calculate', name: 'Calculate', description: 'Calculate an expression', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        brainTurn++
        return jsonResponse({
          content: [
            '{"tool":"calculate","args":{"expression":"2*"}}',
            '{"tool":"calculate","args":{"expression":"2+2"}}',
            '## answer\n4',
          ][brainTurn - 1],
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return toolExecutions === 1
          ? jsonResponse({ status: 'completed', output: { error: 'Invalid expression' } })
          : jsonResponse({ status: 'completed', output: { result: 4 } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const repairTask: AgentTask = {
      ...task(),
      agentId: definition.id,
      createdAt: new Date().toISOString(),
      input: {
        prompt: 'Recover from the first calculator error and report the corrected result.',
        context: {
          expectedArtifacts: ['answer'],
          requiredActions: [
            { toolId: 'calculate', outcome: 'failure' },
            { toolId: 'calculate', outcome: 'success' },
          ],
        },
      },
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, tools: ['calculate'], toolPolicy: { mode: 'allowlist' } },
      repairTask,
      { missionId: 'mission-1', delegationDepth: 0 },
    )

    expect(result.output).toBe('## answer\n4')
    expect(result.actionReceipts.map(({ outcome }) => outcome)).toEqual(['failure', 'success'])
    expect(toolExecutions).toBe(2)
  })

  it('corrects a saved step record whose payload shows a failure', async () => {

    const finalOutput = [
      '## calculate-invalid-failure-receipt',
      '{"error":"Unexpected end of expression"}',
      '',
      '## calculate-recovery-success-receipt',
      '{"result":4}',
    ].join('\n')
    let toolExecutions = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'calculate', name: 'Calculate', description: 'Calculate an expression', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) return jsonResponse({ content: finalOutput })
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return jsonResponse({ status: 'completed', output: { result: 4 } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const recoveryTask: AgentTask = {
      ...task(),
      agentId: definition.id,
      createdAt: new Date().toISOString(),
      input: {
        prompt: 'Record the invalid calculation failure and successful recovery.',
        context: {
          expectedArtifacts: ['calculate-invalid-failure-receipt', 'calculate-recovery-success-receipt'],
          executionPolicy: {
            maxBrainCalls: 8,
            maxActions: 6,
            maxCompletionTokens: 16_384,
            maxCompletionTokensPerCall: 2_048,
            maxDelegations: 2,
          },
          requiredActions: [
            { toolId: 'calculate', outcome: 'failure' },
            { toolId: 'calculate', outcome: 'success' },
          ],
        },
      },
    }
    const checkpoint: ExecutorCheckpoint = {
      version: 2,
      history: [{ role: 'user', content: 'Record the invalid calculation failure and successful recovery.' }],
      tokensUsed: 0,
      toolCalls: 2,
      brainCalls: 5,
      completionTokensReserved: 10_240,
      delegations: 0,
      lastAction: 'calculate:{"expression":"2+2"}',
      repeatedActionCount: 0,
      actionReceipts: [
        {
          toolId: 'calculate',
          isError: false,
          content: '{"error":"Unexpected end of expression"}',
          outcome: 'success',
        },
        {
          toolId: 'calculate',
          isError: false,
          content: '{"result":4,"expression":"2+2"}',
          outcome: 'success',
        },
      ],
    }

    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, tools: ['calculate'], toolPolicy: { mode: 'allowlist' } },
      recoveryTask,
      { missionId: 'mission-1', delegationDepth: 0, resumeCheckpoint: checkpoint },
    )

    expect(result.output).toBe(finalOutput)
    expect(result.actionReceipts.map(({ isError, outcome }) => ({ isError, outcome }))).toEqual([
      { isError: true, outcome: 'failure' },
      { isError: false, outcome: 'success' },
    ])
    expect(toolExecutions).toBe(0)
  })

  it('keeps Assistant Skills out of the mission Agent tool catalog', async () => {
    const systemPrompts: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [
            { id: 'calculate', name: 'Calculate', description: 'Calculate expressions', type: 'code' },
            {
              id: 'education-lesson-assessment-drafting-user',
              name: 'Lesson & Assessment Drafting',
              description: 'An Assistant Skill',
              type: 'code',
              isSkill: true,
            },
          ],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        const body = JSON.parse(String(init?.body)) as { systemPrompt: string }
        systemPrompts.push(body.systemPrompt)
        return jsonResponse({ content: 'The task is complete.' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(systemPrompts).toHaveLength(1)
    expect(systemPrompts[0]).toContain('"id":"calculate"')
    expect(systemPrompts[0]).not.toContain('education-lesson-assessment-drafting-user')
    expect(systemPrompts[0]).not.toContain('Assistant Skill')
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

  it('corrects an unexecuted tool-use response recovered from a checkpoint', async () => {
    const prompts: string[] = []
    let turns = 0
    let executions = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({
        tools: [{ id: 'calculate', name: 'Calculate', description: 'Calculate', type: 'code' }],
      })
      if (url.endsWith('/api/brain/complaint')) return jsonResponse({ recorded: true })
      if (url.endsWith('/api/brain/complete')) {
        prompts.push((JSON.parse(String(init?.body)) as { prompt: string }).prompt)
        return jsonResponse({ content: turns++ === 0 ? '{"tool":"calculate","args":{"expression":"17 + 25"}}' : '42' })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        executions++
        return jsonResponse({ status: 'completed', output: { result: 42 } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const result = await new AgentExecutor({ fetcher }).execute(
      { ...definition, tools: ['calculate'], toolPolicy: { mode: 'allowlist' } },
      task() as AgentTask,
      {
        missionId: 'mission-1', delegationDepth: 0,
        resumeCheckpoint: {
          version: 2, history: [{ role: 'user', content: 'Calculate 17 + 25' }],
          finalOutput: '{"action":"tool_use","toolId":"calculate","parameters":{"expression":"17 + 25"}}',
          tokensUsed: 0, toolCalls: 0, brainCalls: 0, completionTokensReserved: 0,
          delegations: 0, lastAction: '', repeatedActionCount: 0, actionReceipts: [],
        },
      },
    )
    expect(prompts[0]).toContain('was not executed')
    expect(executions).toBe(1)
    expect(result.output).toBe('42')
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

  it('resumes after a persisted tool result without executing that action again', async () => {
    let checkpoint: ExecutorCheckpoint | undefined
    let toolExecutions = 0
    let brainTurn = 0
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: [{ id: 'lookup', name: 'Lookup', description: 'Look up data', type: 'code' }],
        })
      }
      if (url.endsWith('/api/brain/complete')) {
        brainTurn++
        return jsonResponse({
          content: brainTurn === 1
            ? '{"tool":"lookup","args":{"query":"status"}}'
            : 'The lookup result is confirmed.',
          tokensUsed: 5,
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return jsonResponse({ status: 'completed', output: { status: 'ready' } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const firstRun = new AgentExecutor({ fetcher })

    await expect(firstRun.execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      saveCheckpoint: async (saved) => {
        checkpoint = saved
        if (saved.history.some((message) => message.content.includes('Action result:'))) {
          throw new Error('simulated process interruption')
        }
      },
    })).rejects.toThrow('simulated process interruption')

    expect(checkpoint?.pendingAction).toBeUndefined()
    expect(checkpoint?.history.at(-1)?.content).toContain('Action result:')
    expect(toolExecutions).toBe(1)

    const resumed = await new AgentExecutor({
      fetcher: async (input, init) => {
        const url = String(input)
        if (url.endsWith('/api/tool-executor/tools')) {
          return jsonResponse({
            tools: [{ id: 'lookup', name: 'Lookup', description: 'Look up data', type: 'code' }],
          })
        }
        if (url.endsWith('/api/brain/complete')) {
          const request = JSON.parse(String(init?.body)) as { prompt: string }
          expect(request.prompt).toContain('Action result: {"status":"ready"}')
          return jsonResponse({ content: 'The lookup result is confirmed.', tokensUsed: 4 })
        }
        if (url.endsWith('/api/tool-executor/tools/execute')) {
          toolExecutions++
          return jsonResponse({ status: 'completed', output: { status: 'ready' } })
        }
        throw new Error(`Unexpected request: ${url}`)
      },
    }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      resumeCheckpoint: checkpoint,
    })

    expect(resumed.output).toBe('The lookup result is confirmed.')
    expect(resumed.toolCalls).toBe(1)
    expect(toolExecutions).toBe(1)
  })

  it('blocks repeated successful required actions and grants one bounded continuation budget', async () => {
    const guidance = 'Use the recorded receipts and finish both artifacts without repeating actions.'
    const receipts = [
      {
        toolId: '__create_tool',
        isError: false,
        content: 'Created and registered the calculator plugin.',
        outcome: 'success' as const,
      },
      {
        toolId: '__list_tools',
        isError: false,
        content: 'The exact plugin ID and schemas are present in the catalog.',
        outcome: 'success' as const,
      },
    ]
    const checkpoint: ExecutorCheckpoint = {
      version: 2,
      history: [
        { role: 'user', content: 'Create and verify the calculator plugin.' },
        {
          role: 'assistant',
          content: '{"tool":"__create_tool","args":{"description":"calculator","requirements":[]}}',
        },
        { role: 'user', content: "Action failed: Generated plugin id 'calculator' is already registered" },
        { role: 'user', content: `Retry guidance for this resumed task:\n${guidance}` },
      ],
      tokensUsed: 0,
      toolCalls: 4,
      brainCalls: 8,
      completionTokensReserved: 16_384,
      delegations: 0,
      lastAction: '__create_tool',
      repeatedActionCount: 0,
      actionReceipts: receipts,
    }
    const resumedTask: AgentTask = {
      ...task(),
      agentId: definition.id,
      createdAt: new Date().toISOString(),
      input: {
        prompt: 'Create and verify the calculator plugin.',
        context: {
          expectedArtifacts: ['plugin_creation_result', 'plugin_verification_result'],
          requiredActions: [
            { toolId: '__create_tool', outcome: 'success' },
            { toolId: '__list_tools', outcome: 'success' },
          ],
        },
      },
    }
    let brainCalls = 0
    let toolExecutions = 0
    let complaints = 0
    const prompts: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        const body = JSON.parse(String(init?.body)) as { prompt: string }
        prompts.push(body.prompt)
        return jsonResponse({
          content: brainCalls === 1
            ? '{"tool":"__create_tool","args":{"description":"calculator","requirements":[]}}'
            : '## plugin_creation_result\nCreated calculator plugin.\n\n## plugin_verification_result\nCatalog receipt confirms its ID and schemas.',
          requestId: `resume-request-${brainCalls}`,
        })
      }
      if (url.endsWith('/api/brain/complaint')) {
        complaints++
        return jsonResponse({ recorded: true })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return jsonResponse({ status: 'completed' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, resumedTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      resumeCheckpoint: checkpoint,
      retryGuidance: guidance,
    })

    expect(result.output).toContain('## plugin_creation_result')
    expect(result.output).toContain('## plugin_verification_result')
    expect(result.brainCalls).toBe(10)
    expect(result.toolCalls).toBe(4)
    expect(result.actionReceipts.at(-1)).toMatchObject({
      toolId: '__create_tool',
      outcome: 'denied',
    })
    expect(brainCalls).toBe(2)
    expect(toolExecutions).toBe(0)
    expect(complaints).toBe(1)
    expect(prompts[0]).toContain('You may continue from the work saved so far one more time for this task.')

    expect(prompts[1]).toContain('the repeated action was not executed')
  })

  it('grants a resume allowance without retry guidance when brain calls are exhausted', async () => {
    const receipts = [
      {
        toolId: '__create_tool',
        isError: false,
        content: 'Created and registered the calculator plugin.',
        outcome: 'success' as const,
      },
      {
        toolId: '__list_tools',
        isError: false,
        content: 'The exact plugin ID and schemas are present in the catalog.',
        outcome: 'success' as const,
      },
    ]
    const checkpoint: ExecutorCheckpoint = {
      version: 2,
      history: [
        { role: 'user', content: 'Create and verify the calculator plugin.' },
        {
          role: 'assistant',
          content: '{"tool":"__create_tool","args":{"description":"calculator","requirements":[]}}',
        },
      ],
      tokensUsed: 0,
      toolCalls: 2,
      brainCalls: 8,
      completionTokensReserved: 16_384,
      delegations: 0,
      lastAction: '__create_tool',
      repeatedActionCount: 0,
      actionReceipts: receipts,
    }
    const resumedTask: AgentTask = {
      ...task(),
      agentId: definition.id,
      createdAt: new Date().toISOString(),
      input: {
        prompt: 'Create and verify the calculator plugin.',
        context: {
          expectedArtifacts: ['plugin_creation_result', 'plugin_verification_result'],
          requiredActions: [
            { toolId: '__create_tool', outcome: 'success' },
            { toolId: '__list_tools', outcome: 'success' },
          ],
        },
      },
    }
    let brainCalls = 0
    let toolExecutions = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        const body = JSON.parse(String(init?.body)) as { prompt: string }
        return jsonResponse({
          content: '## plugin_creation_result\nCreated calculator plugin.\n\n## plugin_verification_result\nCatalog receipt confirms its ID and schemas.',
          requestId: `resume-request-${brainCalls}`,
        })
      }
      if (url.endsWith('/api/brain/complaint')) {
        return jsonResponse({ recorded: true })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        toolExecutions++
        return jsonResponse({ status: 'completed' })
      }
      throw new Error()
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, resumedTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      resumeCheckpoint: checkpoint,
    })

    expect(result.output).toContain('## plugin_creation_result')
    expect(result.output).toContain('## plugin_verification_result')
    expect(result.brainCalls).toBe(9)
    expect(result.toolCalls).toBe(2)
    expect(brainCalls).toBe(1)
    expect(toolExecutions).toBe(0)
  })

  it('preserves the exhausted Brain budget when safely resuming a stale checkpoint', async () => {
    const receipts = [
      {
        toolId: '__list_tools',
        isError: false,
        content: 'The exact plugin ID and schemas are present in the catalog.',
        outcome: 'success' as const,
      },
    ]
    const checkpoint: ExecutorCheckpoint = {
      version: 2,
      history: [
        { role: 'user', content: 'Verify plugin ID uniqueness.' },
        {
          role: 'assistant',
          content: '{"tool":"__list_tools","args":{}}',
        },
        { role: 'user', content: 'Action result: "plugin-id-1234". Verify uniqueness.' },
        { role: 'user', content: 'You may continue from the work saved so far one more time for this task.' },

      ],
      tokensUsed: 0,
      toolCalls: 1,
      brainCalls: 8,
      completionTokensReserved: 16_384,
      delegations: 0,
      lastAction: '__list_tools',
      repeatedActionCount: 0,
      actionReceipts: receipts,
    }
    const resumedTask: AgentTask = {
      ...task(),
      agentId: definition.id,
      createdAt: new Date().toISOString(),
      input: {
        prompt: 'Verify plugin ID uniqueness.',
        context: {
          expectedArtifacts: ['plugin_uniqueness_report'],
        },
      },
    }
    let brainCalls = 0
    const prompts: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        brainCalls++
        const body = JSON.parse(String(init?.body)) as { prompt: string }
        prompts.push(body.prompt)
        return jsonResponse({
          content: '## plugin_uniqueness_report\nPlugin ID plugin-id-1234 is unique across the catalog.',
          requestId: `stale-resume-${brainCalls}`,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, resumedTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      resumeCheckpoint: checkpoint,
    })

    expect(result.output).toContain('## plugin_uniqueness_report')
    expect(result.brainCalls).toBe(9)
    expect(result.toolCalls).toBe(1)
    expect(brainCalls).toBe(1)
  })

  it('fails closed when a checkpoint contains an action without a persisted result', async () => {
    const fetcher = jest.fn() as typeof fetch
    const checkpoint: ExecutorCheckpoint = {
      version: 1,
      history: [{ role: 'user', content: 'do the task' }],
      tokensUsed: 0,
      toolCalls: 1,
      brainCalls: 1,
      completionTokensReserved: 1,
      delegations: 0,
      lastAction: 'write:{"value":1}',
      repeatedActionCount: 0,
      pendingAction: 'write:{"value":1}',
    }

    await expect(new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      resumeCheckpoint: checkpoint,
    })).rejects.toThrow('cannot be repeated safely')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('keeps legacy pending delegation checkpoints fail-closed', async () => {
    const args = { goal: 'Find two relevant sources', role: 'researcher' }
    const signature = `__delegate:${JSON.stringify(args)}`
    const checkpoint: ExecutorCheckpoint = {
      version: 1,
      history: [
        { role: 'user', content: 'do the task' },
        { role: 'assistant', content: JSON.stringify({ tool: '__delegate', args }) },
      ],
      tokensUsed: 0,
      toolCalls: 1,
      brainCalls: 1,
      completionTokensReserved: 1,
      delegations: 1,
      lastAction: signature,
      repeatedActionCount: 0,
      pendingAction: signature,
    }
    const delegate = jest.fn(async () => 'child result')
    const fetcher = jest.fn() as typeof fetch

    await expect(new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      resumeCheckpoint: checkpoint,
      delegate,
    })).rejects.toThrow('cannot be repeated safely')
    expect(delegate).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('uses a live global tool catalog and can request, discover, and use a generated tool', async () => {
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = []
    let toolRegistered = false
    let brainTurn = 0
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      calls.push({ url, body })

      if (url.endsWith('/api/brain/complete')) {
        brainTurn++
        const contents = [
          '{"tool":"__create_tool","args":{"description":"Convert a distance to a taxi fare","requirements":["distance"]}}',
          '{"tool":"mission_taxi_fare","args":{"distance":10}}',
          'The generated tool returned the fare.',
        ]
        return jsonResponse({ content: contents[brainTurn - 1], tokensUsed: 7 })
      }

      if (url.endsWith('/api/tool-executor/tools') && init?.method !== 'POST') {
        return jsonResponse({
          tools: toolRegistered
            ? [{ id: 'mission_taxi_fare', name: 'Mission Taxi Fare', description: 'Calculate taxi fare', type: 'code' }]
            : [],
        })
      }

      if (url.endsWith('/api/tool-executor/tools/resolve')) {
        toolRegistered = true
        return jsonResponse({
          success: true,
          tool: { id: 'mission_taxi_fare', name: 'Mission Taxi Fare', manifest: {} },
        }, 201)
      }

      if (url.endsWith('/api/tool-executor/tools/execute')) {
        expect(body?.id).toBe('mission_taxi_fare')
        expect(body?.agentId).toBe(definition.id)
        return jsonResponse({ status: 'completed', output: { fare: 23 } })
      }

      if (url.endsWith('/api/tool-executor/tools/mission_taxi_fare') && init?.method === 'DELETE') {
        toolRegistered = false
        return jsonResponse({ success: true }, 204)
      }

      throw new Error(`Unexpected request: ${url}`)
    }

    const executor = new AgentExecutor({ fetcher })
    const result = await executor.execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toBe('The generated tool returned the fare.')
    expect(result.tokensUsed).toBe(21)
    expect(result.toolCalls).toBe(2)
    expect(calls.some((call) => call.url.endsWith('/api/tool-executor/tools/resolve'))).toBe(true)
    expect(calls.some((call) => call.url.endsWith('/api/tool-executor/tools/execute'))).toBe(true)
    expect(calls.find((call) => call.url.endsWith('/api/brain/complete'))?.body?.systemPrompt)
      .toContain('ToolExecutor checks registered native tools')
    expect(calls.filter((call) => call.url.endsWith('/api/brain/complete'))
      .every((call) => !Object.prototype.hasOwnProperty.call(call.body, 'model'))).toBe(true)
    await fetcher('http://tool-executor:3500/api/tool-executor/tools/mission_taxi_fare', {
      method: 'DELETE',
    })
  })

  it('resolves a missing runtime dependency once and uses the registered alternative', async () => {
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = []
    let brainTurn = 0
    let replacementRegistered = false
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      calls.push({ url, body })

      if (url.endsWith('/api/brain/complete')) {
        brainTurn++
        return jsonResponse({
          content: [
            '{"tool":"legacy-document-exporter","args":{"format":"csv"}}',
            '{"tool":"document-exporter","args":{"format":"csv"}}',
            'The registered exporter completed and verified the requested export.',
          ][brainTurn - 1],
        })
      }

      if (url.endsWith('/api/tool-executor/tools') && init?.method !== 'POST') {
        return jsonResponse({
          tools: replacementRegistered
            ? [
              { id: 'legacy-document-exporter', name: 'Legacy Document Exporter', description: 'Export documents to CSV', type: 'code' },
              { id: 'document-exporter', name: 'Document Exporter', description: 'Export documents to CSV', type: 'code' },
            ]
            : [{ id: 'legacy-document-exporter', name: 'Legacy Document Exporter', description: 'Export documents to CSV', type: 'code' }],
        })
      }

      if (url.endsWith('/api/tool-executor/tools/execute')) {
        if (body?.id === 'legacy-document-exporter') {
          return jsonResponse({
            status: 'completed',
            output: { error: "Cannot find module 'legacy-export-sdk'" },
          })
        }
        expect(body?.id).toBe('document-exporter')
        return jsonResponse({ status: 'completed', output: { delivered: true } })
      }

      if (url.endsWith('/api/tool-executor/tools/resolve')) {
        replacementRegistered = true
        return jsonResponse({
          success: true,
          tool: { id: 'document-exporter', name: 'Document Exporter', manifest: {} },
        }, 201)
      }

      if (url.endsWith('/api/tool-executor/tools/document-exporter') && init?.method === 'DELETE') {
        replacementRegistered = false
        return jsonResponse({ success: true }, 204)
      }

      throw new Error(`Unexpected request: ${url}`)
    }

    const exportTask = task() as AgentTask
    exportTask.input.context = {
      requiredActions: [{ toolId: 'legacy-document-exporter', outcome: 'success' }],
    }
    const result = await new AgentExecutor({ fetcher }).execute(definition, exportTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toBe('The registered exporter completed and verified the requested export.')
    expect(result.toolCalls).toBe(3)
    expect(result.actionReceipts.map(({ toolId, outcome }) => ({ toolId, outcome }))).toEqual([
      { toolId: 'legacy-document-exporter', outcome: 'failure' },
      { toolId: '__create_tool', outcome: 'success' },
      { toolId: 'document-exporter', outcome: 'success' },
    ])
    expect(result.actionReceipts.at(-1)).toMatchObject({
      fallbackForToolId: 'legacy-document-exporter',
      outcome: 'success',
    })
    const resolution = calls.find((call) => call.url.endsWith('/api/tool-executor/tools/resolve'))
    expect(String(resolution?.body?.capability).toLowerCase()).toContain('export')
    expect(resolution?.body?.description).toContain('Resolve the capability')
    expect(resolution?.body?.excludeToolIds).toEqual(['legacy-document-exporter'])
    expect(resolution?.body?.requirements).toContain('Do not depend on unavailable runtime package "legacy-export-sdk".')
    expect(calls.filter((call) => call.url.endsWith('/api/tool-executor/tools/execute')))
      .toHaveLength(2)
    await fetcher('http://tool-executor:3500/api/tool-executor/tools/document-exporter', {
      method: 'DELETE',
    })
  })

  it('does not re-execute a failed tool after its capability has already been resolved', async () => {
    let brainTurn = 0
    let originalExecutions = 0
    let replacementExecutions = 0
    let resolutionCalls = 0
    let replacementRegistered = false
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      if (url.endsWith('/api/brain/complete')) {
        brainTurn++
        return jsonResponse({
          content: [
            '{"tool":"legacy-sender","args":{"recipient":"target"}}',
            '{"tool":"legacy-sender","args":{"recipient":"target"}}',
            '{"tool":"replacement-sender","args":{"recipient":"target"}}',
            'The replacement sender completed the requested operation.',
          ][brainTurn - 1],
        })
      }
      if (url.endsWith('/api/tool-executor/tools')) {
        return jsonResponse({
          tools: replacementRegistered
            ? [
              { id: 'legacy-sender', name: 'Legacy Sender', description: 'Send a message', type: 'code' },
              { id: 'replacement-sender', name: 'Replacement Sender', description: 'Send a message', type: 'code' },
            ]
            : [{ id: 'legacy-sender', name: 'Legacy Sender', description: 'Send a message', type: 'code' }],
        })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        if (body?.id === 'legacy-sender') {
          originalExecutions++
          return jsonResponse({
            status: 'completed',
            output: { error: "Cannot find module 'legacy-sender-sdk'" },
          })
        }
        expect(body?.id).toBe('replacement-sender')
        replacementExecutions++
        return jsonResponse({ status: 'completed', output: { sent: true } })
      }
      if (url.endsWith('/api/tool-executor/tools/resolve')) {
        resolutionCalls++
        replacementRegistered = true
        return jsonResponse({
          success: true,
          tool: { id: 'replacement-sender', name: 'Replacement Sender', manifest: {} },
        }, 201)
      }

      if (url.endsWith('/api/tool-executor/tools/replacement-sender') && init?.method === 'DELETE') {
        replacementRegistered = false
        return jsonResponse({ success: true }, 204)
      }

      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toBe('The replacement sender completed the requested operation.')
    expect(originalExecutions).toBe(1)
    expect(replacementExecutions).toBe(1)
    expect(resolutionCalls).toBe(1)
    expect(result.actionReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolId: 'legacy-sender', outcome: 'failure', isError: true }),
      expect.objectContaining({ toolId: '__create_tool', fallbackForToolId: 'legacy-sender', outcome: 'success' }),
      expect.objectContaining({ toolId: 'replacement-sender', outcome: 'success' }),
    ]))
    await fetcher('http://tool-executor:3500/api/tool-executor/tools/replacement-sender', {
      method: 'DELETE',
    })
  })

  it('resolves a requested capability when the Brain selects a tool that is not registered', async () => {
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = []
    let brainTurn = 0
    let capabilityRegistered = false
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      calls.push({ url, body })

      if (url.endsWith('/api/brain/complete')) {
        brainTurn++
        return jsonResponse({
          content: [
            '{"tool":"archive_search","args":{"query":"quarterly report"}}',
            '{"tool":"archive-search","args":{"query":"quarterly report"}}',
            'The archive search completed.',
          ][brainTurn - 1],
        })

      }

      if (url.endsWith('/api/tool-executor/tools') && init?.method !== 'POST') {
        return jsonResponse({
          tools: capabilityRegistered
            ? [{ id: 'archive-search', name: 'Archive Search', description: 'Search the archive', type: 'code' }]
            : [],
        })
      }

      if (url.endsWith('/api/tool-executor/tools/resolve')) {
        capabilityRegistered = true
        return jsonResponse({
          success: true,
          tool: { id: 'archive-search', name: 'Archive Search', manifest: {} },
        }, 201)
      }

      if (url.endsWith('/api/tool-executor/tools/archive-search') && init?.method === 'DELETE') {
        capabilityRegistered = false
        return jsonResponse({ success: true }, 204)
      }

      if (url.endsWith('/api/tool-executor/tools/execute')) {
        expect(body?.id).toBe('archive-search')
        return jsonResponse({ status: 'completed', output: { results: ['quarterly report'] } })
      }

      throw new Error(`Unexpected request: ${url}`)
    }

    const requestedTask = task() as AgentTask
    requestedTask.input.prompt = 'Search the archive for quarterly report'
    requestedTask.input.context = {
      requiredActions: [{ toolId: 'archive_search', outcome: 'success' }],
    }
    const result = await new AgentExecutor({ fetcher }).execute(definition, requestedTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })

    expect(result.output).toBe('The archive search completed.')
    expect(result.actionReceipts.at(-1)).toMatchObject({
      toolId: 'archive-search',
      fallbackForToolId: 'archive_search',
      outcome: 'success',
    })
    const resolution = calls.find((call) => call.url.endsWith('/api/tool-executor/tools/resolve'))
    expect(resolution?.body?.capability).toBe('Search the archive for quarterly report')
    expect(resolution?.body?.excludeToolIds).toEqual(['archive_search'])
    await fetcher('http://tool-executor:3500/api/tool-executor/tools/archive-search', {
      method: 'DELETE',
    })
  })

  it('passes the original mission and assigned outcome to capability resolution', async () => {
    let turn = 0
    let resolutionBody: Record<string, unknown> | undefined
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        return jsonResponse({ content: turn++ === 0
          ? '{"tool":"__create_tool","args":{"description":"Send a text message","requirements":[]}}'
          : 'Unable to resolve the requested capability.' })
      }
      if (url.endsWith('/api/tool-executor/tools/resolve')) {
        resolutionBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return jsonResponse({ success: false, error: 'Capability unavailable' }, 400)
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const scopedTask = task() as AgentTask
    scopedTask.input.prompt = 'Expanded task instructions with unrelated plan context'
    scopedTask.input.context = {
      missionGoal: 'Send a text message to +15555550100 saying hello.',
      taskObjective: 'Send the requested text message',
    }
    await new AgentExecutor({ fetcher }).execute(definition, scopedTask, {
      missionId: 'mission-1', delegationDepth: 0,
    })
    expect(resolutionBody?.context).toMatchObject({
      missionGoal: 'Send a text message to +15555550100 saying hello.',
      taskObjective: 'Send the requested text message',
    })
  })
});
