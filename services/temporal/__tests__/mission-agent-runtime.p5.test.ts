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

describe('MissionAgentRuntime (part 5)', () => {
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
  it('does not hide agent-runtime outages as missing agents', async () => {
    const requests: string[] = []
    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      requests.push(String(input))
      return jsonResponse({ error: 'unavailable' }, 503)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })
    await expect(runtime.getOrCreateAgent('researcher', task.systemPrompt))
      .rejects.toThrow('failed (503)')
    expect(requests).toHaveLength(1)
  })
  it('uses canonical generated Agent IDs in URL paths', async () => {
    const requests: string[] = []
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      requests.push(String(input))
      return init?.method !== 'POST'
        ? jsonResponse({ error: 'not found' }, 404)
        : jsonResponse({ id: 'created' }, 201)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })

    await runtime.getOrCreateAgent('verification analyst', task.systemPrompt)

    expect(requests).toEqual([
      'http://agent-runtime:3400/api/agent-runtime/missions/mission-1/agents/agent-mission-1-verification-analyst',
      'http://agent-runtime:3400/api/agent-runtime/missions/mission-1/agents',
      'http://agent-runtime:3400/api/agent-runtime/missions/mission-1/agents',
      'http://agent-runtime:3400/api/agent-runtime/missions/mission-1/agents/agent-mission-1-verification-analyst/start',
    ])
  })
  it('reuses an existing agent whose role differs only by an Agent suffix', async () => {
    const alias: AgentDefinition = {
      id: 'agent-mission-1-Execution Agent',
      tenantId: 'tenant-1',
      name: 'Execution Agent Agent',
      description: 'Existing mission executor',
      type: 'Execution Agent',
      systemPrompt: 'Execute mission tasks',
      tools: [],
      metadata: { agentRole: 'Execution Agent' },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    const requests: string[] = []
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      requests.push(`${init?.method || 'GET'} ${String(input)}`)
      if (init?.method === 'POST') return jsonResponse({ id: alias.id }, 200)
      if (String(input).endsWith('/agents')) return jsonResponse({ agents: [alias] })
      return jsonResponse({ error: 'not found' }, 404)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })

    await expect(runtime.getOrCreateAgent('execution', task.systemPrompt)).resolves.toBe(alias.id)
    expect(requests).toEqual([
      'GET http://agent-runtime:3400/api/agent-runtime/missions/mission-1/agents/agent-mission-1-execution',
      'GET http://agent-runtime:3400/api/agent-runtime/missions/mission-1/agents',
      `POST http://agent-runtime:3400/api/agent-runtime/missions/mission-1/agents/${encodeURIComponent(alias.id)}/start`,
    ])
  })
});
