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

describe('AgentExecutor (part 6)', () => {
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
});
