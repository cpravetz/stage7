import { applyPhaseReview, MissionAgentRuntime, resolveTaskOptimizeFor } from '../src/agent/MissionAgentRuntime'
import {
  AgentDefinition,
  AgentTask,
  BRAIN_OPTIMIZE_FOR_CONTEXT_KEY,
  BRAIN_ROUTING_SESSION_CONTEXT_KEY,
  DEFAULT_AGENT_EXECUTION_POLICY,
} from '@stage7/shared'
import { Plan, Phase, Task } from '@stage7/shared'
import { createCompletedTaskSummary } from '../src/types/workflow'
import { BrainClient } from '../src/brain/BrainClient'

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response
}

const agent: AgentDefinition = {
  id: 'agent-mission-1-researcher',
  tenantId: 'tenant-1',
  name: 'researcher Agent',
  description: 'Mission agent',
  type: 'researcher',
  systemPrompt: 'You research carefully.',
  tools: [],
  metadata: { missionId: 'mission-1', agentRole: 'researcher' },
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
}

const task: Task = {
  id: 'task-1',
  title: 'Research the topic',
  description: 'Find and synthesize relevant facts.',
  agentRole: 'researcher',
  systemPrompt: 'You research carefully.',
  dependsOnTaskIds: [],
  expectedArtifacts: ['research.md'],
  requiredActions: [],
  status: 'pending',
  artifacts: [],
}

const phase: Phase = {
  id: 'phase-1',
  name: 'Research',
  goal: 'Understand the topic',
  tasks: [task],
  requiresApproval: false,
  status: 'in_progress',
}

const plan: Plan = {
  summary: 'Research and report',
  estimatedDuration: '1 hour',
  estimatedCost: 'low',
  requiresClarification: false,
  clarificationQuestions: [],
  clarificationAnswers: [],
  phases: [phase],
}

describe('MissionAgentRuntime (part 2)', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })
  it.each([false, true])('preserves incomplete results and receipts after recovery=%s', async (recover) => {
    const receipt = { toolId: 'email_sender', isError: false, outcome: 'success', content: '{"id":"email-1"}' }
    const completed = {
      taskId: 'mission-1:phase-1:task-1',
      status: 'completed',
      result: { output: 'The other action could not be completed.', incompleteReason: 'Missing SMS receipt.', actionReceipts: [receipt] },
    }
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/execute')) return recover ? jsonResponse({ error: 'Task is already running' }, 500) : jsonResponse(completed)
      if (url.endsWith('/tasks') && init?.method === 'POST') return jsonResponse({ taskId: completed.taskId })
      if (url.endsWith(`/tasks/${completed.taskId}/events`)) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`event: task\ndata: ${JSON.stringify(completed)}\n\n`))
            controller.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const runtime = new MissionAgentRuntime({ missionId: 'mission-1', tenantId: 'tenant-1', agentRuntimeUrl: 'http://agent-runtime:3400' })
    const result = await runtime.executePromptTask(agent.id, {
      taskId: completed.taskId,
      type: 'researcher',
      prompt: 'Continue the task.',
    })
    expect(result.incompleteReason).toBe('Missing SMS receipt.')
    expect(result.actionReceipts).toEqual([receipt])
    const receiptArtifact = result.artifacts.find((artifact) => artifact.name === 'system-action-receipts.json')
    expect(receiptArtifact).toBeDefined()
    expect(JSON.parse(receiptArtifact!.content as string)).toEqual([receipt])
  })
  it('reports malformed mission-completion output and retries the structured decision contract', async () => {
    const complaints: Array<{ requestId: string; reason: string; missionId: string }> = []
    const prompts: string[] = []
    const completionOutputs = [
      'No.',
      '{"satisfied":false,"gaps":["concrete unmet requirement"]}',
      '{"satisfied":true,"gaps":[]}',
    ]
    const evaluatorAgent: AgentDefinition = {
      ...agent,
      id: 'agent-mission-1-mission-evaluator-retry-5',
      type: 'mission-evaluator',
    }
    let submittedTask: Record<string, unknown> | undefined
    const submittedTaskIds: string[] = []
    let completionAttempt = 0
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method || 'GET'
      if (url.endsWith('/api/brain/complaint')) {
        complaints.push(JSON.parse(String(init?.body)) as {
          requestId: string;
          reason: string;
          missionId: string;
        })
        return jsonResponse({ recorded: true })
      }
      if (url.endsWith(`/missions/mission-1/agents/${evaluatorAgent.id}`) && method === 'GET') {
        return jsonResponse(evaluatorAgent)
      }
      if (url.endsWith(`/missions/mission-1/agents/${evaluatorAgent.id}/start`)) return jsonResponse({})
      if (url.endsWith('/tasks') && method === 'POST') {
        submittedTask = JSON.parse(String(init?.body)) as Record<string, unknown>
        submittedTaskIds.push(String(submittedTask.taskId))
        const bodyInput = submittedTask.input as Record<string, unknown>
        prompts.push(String(bodyInput.prompt))
        return jsonResponse({
          agentId: evaluatorAgent.id,
          taskId: submittedTask.taskId,
          type: 'mission-completion-review',
          input: bodyInput,
          priority: 1,
          status: 'pending',
          createdAt: new Date().toISOString(),
        })
      }
      if (url.endsWith('/execute')) {
        completionAttempt++
        const output = completionOutputs[completionAttempt - 1]
        if (!output) throw new Error('Unexpected additional completion review attempt')
        return jsonResponse({
          agentId: evaluatorAgent.id,
          taskId: submittedTask?.taskId,
          type: 'mission-completion-review',
          input: submittedTask?.input,
          priority: 1,
          status: 'completed',
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          result: { output, artifacts: [], tokensUsed: 10, requestId: `review-${completionAttempt}` },
        })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      metadata: { retryCount: 5 },
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })
    const result = await runtime.reviewMissionCompletion('Calculate 2 + 2.', 'Use calculate.', [{
      taskId: 'task-1',
      output: 'The answer is 4.',
      artifactNames: ['system-action-receipts.json'],
      artifacts: [{
        name: 'system-action-receipts.json',
        type: 'evidence',
        content: '[{"toolId":"calculate","isError":false,"content":"{\\"result\\":4}"}]',
      }],
    }, ...Array.from({ length: 10 }, (_, i) => ({
      taskId: `phase-1-mission-recovery-${i + 1}`,
      status: 'failed',
      output: `Old failure ${i + 1}`,
      artifactNames: [],
    })), ...Array.from({ length: 700 }, (_, i) => ({
      taskId: `phase-2-mission-recovery-${i + 1}`,
      status: 'completed',
      output: `\`\`\`json\n{"action":"tool_use","toolId":"lookup","parameters":{"query":"attempt-${i + 1}"}}\n\`\`\``,
      artifactNames: [],
    })), {
      taskId: 'phase-1-mission-recovery-11',
      status: 'failed',
      output: 'Outcome unknown',
      artifactNames: [],
    }, {
      taskId: 'phase-1-mission-recovery-12',
      status: 'failed',
      output: 'Failed with recorded receipt',
      artifactNames: ['system-action-receipts.json'],
      artifacts: [{ name: 'system-action-receipts.json', type: 'evidence', content: '[]' }],
    }])

    expect(result).toEqual({ satisfied: true, gaps: [] })
    expect(completionAttempt).toBe(3)
    expect(submittedTaskIds).toEqual([
      'mission-1:review:completion:retry-5:attempt-1',
      'mission-1:review:completion:retry-5:attempt-2',
      'mission-1:review:completion:retry-5:attempt-3',
    ])
    const completionInput = submittedTask!.input as Record<string, unknown>
    const completionContext = completionInput.context as Record<string, unknown>
    expect(completionContext.executionPolicy).toMatchObject({
      maxBrainCalls: 3,
      maxCompletionTokens: 3_072,
      maxCompletionTokensPerCall: 1_024,
      maxDelegations: 0,
    })
    expect(complaints).toEqual([
      {
        requestId: 'review-1',
        reason: expect.stringContaining('response must be valid JSON'),
        missionId: 'mission-1',
      },
      {
        requestId: 'review-2',
        reason: expect.stringContaining('identify the exact task ID'),
        missionId: 'mission-1',
      },
    ])
    expect(prompts[1]).toContain('Previous response: No.')
    expect(prompts[2]).toContain('Do not return generic gap text')
    expect(prompts[0]).toContain('"omittedHistoricalRecoveryFailures":704')
    expect(prompts[0]).not.toContain('Old failure 1"')
    expect(prompts[0]).not.toContain('attempt-1\\"')
    expect(prompts[0]).toContain('attempt-700')
    expect(prompts[0]).toContain('Outcome unknown')
    expect(prompts[0]).toContain('Failed with recorded receipt')
  })
  it('executes a dependent task and instructs recovery when completed dependency output is unavailable', async () => {
    let submittedPrompt = ''
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method || 'GET'
      if (method === 'POST' && url.endsWith('/tasks')) {
        const body = JSON.parse(String(init?.body || '{}'))
        submittedPrompt = body?.input?.prompt || ''
        return jsonResponse({ taskId: 'agent-task-1', status: 'pending' }, 201)
      }
      if (method === 'POST' && url.endsWith('/tasks/agent-task-1/execute')) {
        return jsonResponse({
          taskId: 'agent-task-1',
          status: 'completed',
          result: { output: 'Recovered missing dependency and completed task.', artifacts: [] },
        }, 200)
      }
      if (method === 'GET' && url.endsWith('/tasks/agent-task-1')) {
        return jsonResponse({
          taskId: 'agent-task-1',
          status: 'completed',
          result: { output: 'Recovered missing dependency and completed task.', artifacts: [] },
        }, 200)
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })

    await expect(runtime.executeTask(
      agent.id,
      { ...task, dependsOnTaskIds: ['missing-source'], expectedArtifacts: [] },
      phase,
      plan,
    )).resolves.toEqual(expect.objectContaining({
      output: 'Recovered missing dependency and completed task.',
    }))

    expect(fetchMock).toHaveBeenCalled()
    expect(submittedPrompt).toContain('missing-source')
    expect(submittedPrompt).toContain('Missing completed dependency results for task ID(s): missing-source')
    expect(submittedPrompt).toContain('Do not treat this as mission failure')
  })
  it('creates and starts an agent only when lookup returns 404', async () => {
    const requests: Array<{ url: string; method: string }> = []
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method || 'GET'
      requests.push({ url, method })
      if (method === 'GET') return jsonResponse({ error: 'not found' }, 404)
      if (method === 'POST') return jsonResponse(agent, 201)
      throw new Error(`Unexpected request: ${method} ${url}`)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })
    await expect(runtime.getOrCreateAgent('researcher', task.systemPrompt))
      .resolves.toBe(agent.id)

    expect(requests.map((request) => request.method)).toEqual(['GET', 'GET', 'POST', 'POST'])
  })
  it('applies validated role-specific tool policies from mission metadata', async () => {
    const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = []
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      requests.push({ url, method, body })
      if (method === 'GET') return jsonResponse({ error: 'not found' }, 404)
      if (url.endsWith('/agents') && method === 'POST') return jsonResponse(body || {}, 201)
      if (method === 'POST') return jsonResponse({})
      throw new Error(`Unexpected request: ${method} ${url}`)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
      metadata: {
        agentToolPolicies: {
          researcher: { mode: 'allowlist', tools: ['web_search', 'fetch_url'] },
          '*': { mode: 'all' },
        },
      },
    })

    await runtime.getOrCreateAgent('researcher', task.systemPrompt)
    const registered = requests.find((request) =>
      request.method === 'POST' && request.url.endsWith('/missions/mission-1/agents'),
    )?.body
    expect(registered).toMatchObject({
      tools: ['web_search', 'fetch_url'],
      toolPolicy: { mode: 'allowlist' },
      metadata: { missionId: 'mission-1', agentRole: 'researcher' },
    })
  })
  it('retries a failed Agent execution once using the same persisted task ID', async () => {
    const executedPaths: string[] = []
    const completedTask: AgentTask = {
      agentId: agent.id,
      taskId: 'mission-1:phase-1:task-1',
      type: 'researcher',
      input: {},
      priority: 1,
      status: 'completed',
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      result: {
        output: '## research.md\nRecovered from the saved checkpoint.',
        artifacts: [],
        tokensUsed: 10,
      },
    }
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method || 'GET'
      if (url.endsWith(`/missions/mission-1/agents/${agent.id}`) && method === 'GET') {
        return jsonResponse(agent)
      }
      if (url.endsWith(`/missions/mission-1/agents/${agent.id}/start`)) return jsonResponse({})
      if (url.endsWith('/tasks') && method === 'POST') {
        return jsonResponse({
          ...completedTask,
          status: 'pending',
          result: undefined,
          completedAt: undefined,
          input: (JSON.parse(String(init?.body)) as Record<string, unknown>).input,
        })
      }
      if (url.endsWith('/tasks/mission-1:phase-1:task-1/execute')) {
        executedPaths.push(url)
        return executedPaths.length === 1
          ? jsonResponse({ error: 'Brain temporarily unavailable' }, 503)
          : jsonResponse(completedTask)
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })
    const agentId = await runtime.getOrCreateAgent('researcher', task.systemPrompt)
    const result = await runtime.executeTask(agentId, task, phase, plan)

    expect(result.output).toBe('## research.md\nRecovered from the saved checkpoint.')
    expect(executedPaths).toHaveLength(2)
    expect(executedPaths[0]).toBe(executedPaths[1])
  })
  it('does not blindly retry a classified non-transient Agent execution failure', async () => {
      let executes = 0
      jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input)
        const method = init?.method || 'GET'
        if (url.endsWith(`/missions/mission-1/agents/${agent.id}`) && method === 'GET') return jsonResponse(agent)
        if (url.endsWith(`/missions/mission-1/agents/${agent.id}/start`)) return jsonResponse({})
        if (url.endsWith('/tasks') && method === 'POST') return jsonResponse({
          agentId: agent.id, taskId: 'mission-1:phase-1:task-1', type: 'researcher',
          input: {}, priority: 1, status: 'pending', createdAt: new Date().toISOString(),
        })
        if (url.endsWith('/tasks/mission-1:phase-1:task-1/execute')) {
          executes++
          return jsonResponse({ error: 'Request is irreducible', failureCode: 'REQUEST_TOO_LARGE' }, 500)
        }
        throw new Error(`Unexpected request: ${method} ${url}`)
      })
      const runtime = new MissionAgentRuntime({
        missionId: 'mission-1', tenantId: 'tenant-1', agentRuntimeUrl: 'http://agent-runtime:3400',
      })
      await expect(runtime.executeTask(agent.id, task, phase, plan)).rejects.toMatchObject({
        failureCode: 'REQUEST_TOO_LARGE',
      })
      expect(executes).toBe(1)
  })
});
