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

describe('AgentExecutor (part 7)', () => {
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
