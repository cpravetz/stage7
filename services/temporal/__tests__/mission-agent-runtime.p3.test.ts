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

describe('MissionAgentRuntime (part 3)', () => {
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
  it('receives an already-running persisted Agent task result through its event stream', async () => {
    const executePaths: string[] = []
    const taskStatusPaths: string[] = []
    const taskPath = `/missions/mission-1/agents/${agent.id}/tasks/mission-1:phase-1:task-1`
    const completedTask: AgentTask = {
      agentId: agent.id,
      taskId: 'mission-1:phase-1:task-1',
      type: 'researcher',
      input: {
        context: { expectedArtifacts: ['research.md'] },
      },
      priority: 1,
      status: 'completed',
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      result: {
        output: '## research.md\nRecovered from the running task.',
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
        executePaths.push(url)
        return jsonResponse({ error: 'Agent task mission-1:phase-1:task-1 is already running' }, 500)
      }
      if (url.endsWith(taskPath) && method === 'GET') {
        taskStatusPaths.push(url)
        return jsonResponse(completedTask)
      }
      if (url.endsWith(`${taskPath}/events`)) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`event: task\ndata: ${JSON.stringify(completedTask)}\n\n`))
            controller.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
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

    expect(result.output).toBe('## research.md\nRecovered from the running task.')
    expect(executePaths).toHaveLength(1)
    expect(taskStatusPaths).toHaveLength(0)
  })
  it('waits for an Agent task notification without requesting task status repeatedly', async () => {
    const taskId = 'mission-1:phase-1:task-1'
    const taskPath = `/missions/mission-1/agents/${agent.id}/tasks/${taskId}`
    const submittedTask: AgentTask = {
      agentId: agent.id,
      taskId,
      type: 'researcher',
      input: {},
      priority: 1,
      status: 'pending',
      createdAt: new Date().toISOString(),
    }
    const completedTask: AgentTask = {
      ...submittedTask,
      status: 'completed',
      completedAt: new Date().toISOString(),
      result: { output: 'The Agent completed after a notification.', artifacts: [], tokensUsed: 1 },
    }
    const statusRequests: string[] = []
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method || 'GET'
      if (url.endsWith('/tasks') && method === 'POST') return jsonResponse(submittedTask)
      if (url.endsWith(`${taskPath}/execute`)) {
        return jsonResponse({ error: `Agent task ${taskId} is already running` }, 500)
      }
      if (url.endsWith(taskPath) && method === 'GET') {
        statusRequests.push(url)
        return jsonResponse(submittedTask)
      }
      if (url.endsWith(`${taskPath}/events`)) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const encoder = new TextEncoder()
            controller.enqueue(encoder.encode(`event: task\ndata: ${JSON.stringify({ ...submittedTask, status: 'running' })}\n\n`))
            setTimeout(() => {
              controller.enqueue(encoder.encode(`event: task\ndata: ${JSON.stringify(completedTask)}\n\n`))
              controller.close()
            }, 10)
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })
    const result = await runtime.executePromptTask(agent.id, {
      taskId,
      type: 'researcher',
      prompt: 'Wait for the running Agent task.',
    })

    expect(result.output).toBe('The Agent completed after a notification.')
    expect(statusRequests).toHaveLength(0)
  })
  it('fails immediately when an already-running persisted Agent task reports a failure', async () => {
    const taskId = 'mission-1:phase-1:task-1'
    const submittedTask: AgentTask = {
      agentId: agent.id,
      taskId,
      type: 'researcher',
      input: {},
      priority: 1,
      status: 'pending',
      createdAt: new Date().toISOString(),
    }
    const failedTask: AgentTask = {
      ...submittedTask,
      status: 'failed',
      error: 'fetch failed',
      completedAt: new Date().toISOString(),
    }
    const statusRequests: string[] = []
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method || 'GET'
      if (url.endsWith('/tasks') && method === 'POST') return jsonResponse(submittedTask)
      if (url.endsWith(`/tasks/${taskId}/execute`)) {
        return jsonResponse({ error: `Agent task ${taskId} is already running` }, 500)
      }
      if (url.endsWith(`/tasks/${taskId}/events`)) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`event: task\ndata: ${JSON.stringify(failedTask)}\n\n`))
            controller.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })

    await expect(runtime.executePromptTask(agent.id, {
      taskId,
      type: 'researcher',
      prompt: 'Resume the persisted Agent task.',
    })).rejects.toThrow('fetch failed')
    expect(statusRequests).toHaveLength(0)
  })
  it('passes one stable Brain routing session through Planner repair tasks', async () => {
    const plannerAgent = { ...agent, id: 'agent-mission-1-planner', type: 'planner' }
    const generatedPlan: Plan = {
      ...plan,
      phases: Array.from({ length: 3 }, (_, index) => ({
        ...phase,
        id: `phase-${index + 1}`,
        name: `Phase ${index + 1}`,
        goal: `Complete phase ${index + 1}`,
        tasks: [{
          ...task,
          id: `phase-${index + 1}-task-1`,
        }],
      })),
    }
    let submittedInput: Record<string, unknown> | undefined
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined

      if (url.endsWith('/missions/mission-1/agents/agent-mission-1-planner') && method === 'GET') {
        return jsonResponse(plannerAgent)
      }
      if (url.endsWith('/agents/agent-mission-1-planner/start')) return jsonResponse({})
      if (url.endsWith('/tasks') && method === 'POST') {
        submittedInput = body?.input as Record<string, unknown>
        return jsonResponse({
          agentId: plannerAgent.id,
          taskId: body?.taskId,
          type: body?.type,
          input: body?.input,
          priority: body?.priority,
          status: 'pending',
          createdAt: new Date().toISOString(),
        })
      }
      if (url.endsWith('/tasks/mission-1:planner:attempt-1/execute')) {
        return jsonResponse({
          agentId: plannerAgent.id,
          taskId: 'mission-1:planner:attempt-1',
          type: 'planning',
          input: {},
          priority: 1,
          status: 'completed',
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          result: { output: JSON.stringify(generatedPlan), artifacts: [], tokensUsed: 0 },
        })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })
    await expect(runtime.generatePlan('Create a plan')).resolves.toMatchObject({
      summary: generatedPlan.summary,
    })

    expect(submittedInput?.context).toMatchObject({
      plannerAttempt: 1,
      [BRAIN_ROUTING_SESSION_CONTEXT_KEY]: 'mission-1:planner',
    })
  })
  it('uses retry-scoped planner agents and task IDs after a mission retry', async () => {
    const plannerAgent = { ...agent, id: 'agent-mission-retry-planner-retry-2', type: 'planner' }
    const taskId = 'mission-retry:planner:retry-2:attempt-1'
    const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = []
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      requests.push({ url, method, body })

      if (url.endsWith(`/agents/${plannerAgent.id}`) && method === 'GET') return jsonResponse({}, 404)
      if (url.endsWith('/agents') && method === 'POST') return jsonResponse(plannerAgent, 201)
      if (url.endsWith(`/agents/${plannerAgent.id}/start`)) return jsonResponse({})
      if (url.endsWith('/tasks') && method === 'POST') {
        return jsonResponse({
          agentId: plannerAgent.id,
          taskId: body?.taskId,
          type: body?.type,
          input: body?.input,
          priority: body?.priority,
          status: 'pending',
          createdAt: new Date().toISOString(),
        }, 201)
      }
      if (url.endsWith(`/tasks/${taskId}/execute`)) {
        return jsonResponse({
          agentId: plannerAgent.id,
          taskId,
          type: 'planning',
          input: {},
          priority: 1,
          status: 'completed',
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          result: { output: JSON.stringify(plan), artifacts: [], tokensUsed: 0 },
        })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-retry',
      tenantId: 'tenant-1',
      metadata: { retryCount: 2 },
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })
    await expect(runtime.generatePlan('Create a plan')).resolves.toMatchObject({
      summary: plan.summary,
    })

    expect(requests.some((request) => request.url.endsWith(`/agents/${plannerAgent.id}`))).toBe(true)
    expect(requests.some((request) => request.url.endsWith(`/tasks/${taskId}/execute`))).toBe(true)
  })
});
