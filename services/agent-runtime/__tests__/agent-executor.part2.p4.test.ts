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

describe('AgentExecutor: credentials, questions, delegation and budgets (part 4)', () => {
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
});
