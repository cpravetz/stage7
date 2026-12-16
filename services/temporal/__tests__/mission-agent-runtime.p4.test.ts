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

describe('MissionAgentRuntime (part 4)', () => {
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
  it('asks the mission Agent to choose only from tasks whose dependencies are complete', async () => {
    const requests: Array<{ url: string; body?: Record<string, unknown> }> = []
    let selectionAttempts = 0
    const selectionPhase: Phase = {
      ...phase,
      tasks: [
        task,
        { ...task, id: 'task-2', title: 'Independent option', dependsOnTaskIds: [] },
        { ...task, id: 'task-3', title: 'Ready after task one', dependsOnTaskIds: ['task-1'] },
      ],
    }
    const selectionPlan = { ...plan, phases: [selectionPhase] }
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      requests.push({ url, body })

      if (url.endsWith('/agents/agent-mission-1-mission-director')) {
        return jsonResponse({ error: 'not found' }, 404)
      }
      if (url.endsWith('/agents') && init?.method !== 'POST') {
        return jsonResponse({ agents: [] })
      }
      if (url.endsWith('/agents') && init?.method === 'POST') {
        return jsonResponse({ ...agent, id: 'agent-mission-1-mission-director' }, 201)
      }
      if (url.endsWith('/agents/agent-mission-1-mission-director/start')) {
        return jsonResponse({})
      }
      if (url.endsWith('/api/brain/complaint')) {
        return jsonResponse({ recorded: true })
      }
      if (url.endsWith('/tasks') && init?.method === 'POST') {
        return jsonResponse({
          taskId: body?.taskId,
          input: body?.input,
          status: 'pending',
        })
      }
      if (/\/tasks\/mission-1:phase-1:selector-2:attempt-\d+\/execute$/.test(url)) {
        selectionAttempts++
        return jsonResponse({
          status: 'completed',
          result: {
            output: selectionAttempts < 3 ? '{"taskId":"not-ready"}' : '{"taskId":"task-3"}',
            artifacts: [],
            tokensUsed: 0,
            requestId: `selection-${selectionAttempts}`,
          },
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })
    const selected = await runtime.selectNextTask(
      'Complete the full mission',
      selectionPlan,
      selectionPhase,
      ['task-1'],
    )

    expect(selected.id).toBe('task-3')
    const submitted = requests.find(({ url }) => url.endsWith('/tasks'))?.body
    const taskInput = submitted?.input as Record<string, unknown>
    const context = taskInput.context as Record<string, unknown>
    expect(context[BRAIN_ROUTING_SESSION_CONTEXT_KEY]).toBe('mission-1:task-selection:phase-1:2')
    expect(taskInput.prompt).toContain('"id":"task-2"')
    expect(taskInput.prompt).toContain('"id":"task-3"')
    expect(taskInput.prompt).not.toContain('"id":"task-1"')
    expect(taskInput.prompt).toContain('Complete the full mission')
    expect(selectionAttempts).toBe(3)
    expect(requests.filter(({ url }) => url.endsWith('/tasks')).at(-1)?.body?.taskId)
      .toBe('mission-1:phase-1:selector-2:attempt-3')
  })
  it('keeps adding follow-up tasks while gaps remain, without an amendment or phase-size cap', () => {
    const baseTasks = Array.from({ length: 8 }, (_, index) => ({
      ...task,
      id: `task-${index + 1}`,
      title: `Existing task ${index + 1}`,
      dependsOnTaskIds: index === 0 ? [] : [`task-${index}`],
      status: 'completed' as const,
    }))
    const basePlan: Plan = {
      ...plan,
      phases: [{ ...phase, tasks: baseTasks }],
    }
    let amendedPlan = basePlan

    for (let index = 1; index <= 10; index++) {
      const currentPhase = amendedPlan.phases[0]!
      const applied = applyPhaseReview(amendedPlan, phase.id, {
        satisfied: false,
        gaps: [`The result needs verification ${index}.`],
        followUpTask: {
          title: `Verify result ${index}`,
          description: `Check the result against requirement ${index}.`,
          agentRole: 'reviewer',
          systemPrompt: `Use the completed outputs from ${currentPhase.tasks.map((item) => item.id).join(', ')} to verify result ${index}.`,
          expectedArtifacts: Array.from({ length: 6 }, (_, artifactIndex) =>
            `verification-${index}-${artifactIndex}.md`,
          ),
          requiredActions: [],
        },
      })

      expect(applied.amendment?.id).toBe(`phase-1-amendment-${index}`)
      expect(applied.amendment?.dependsOnTaskIds).toEqual(currentPhase.tasks.map((item) => item.id))
      for (const existingTask of currentPhase.tasks) {
        expect(applied.amendment?.systemPrompt).toContain(
          `Use the outputs produced by task ${existingTask.id}`,
        )
      }
      expect(applied.amendment?.expectedArtifacts).toHaveLength(6)
      amendedPlan = applied.plan
    }

    expect(amendedPlan.phases[0]?.tasks).toHaveLength(18)
  })
  it('does not append an identical follow-up task more than once', () => {
    const followUpTask = {
      title: 'Complete the market assessment',
      description: 'Choose an AI business opportunity from the completed research.',
      agentRole: 'reviewer',
      systemPrompt: 'Select one opportunity using the output from task-1 and explain the evidence.',
      expectedArtifacts: ['market-assessment.md'],
      requiredActions: [],
    }
    const review = {
      satisfied: false,
      gaps: ['The phase still lacks a selected opportunity.'],
      followUpTask,
    }
    const first = applyPhaseReview(plan, phase.id, review)
    const repeated = applyPhaseReview(first.plan, phase.id, {
      ...review,
      followUpTask: {
        ...followUpTask,
        title: '  COMPLETE   the market assessment ',
        description: 'Choose an AI business opportunity\nfrom the completed research.',
        systemPrompt: 'Use the output from task-1 to choose the same opportunity.',
        expectedArtifacts: ['MARKET-ASSESSMENT.MD'],
        requiredActions: [],
      },
    })

    expect(first.amendment?.id).toBe('phase-1-amendment-1')
    expect(repeated.amendment).toBeUndefined()
    expect(repeated.plan).toBe(first.plan)
    expect(repeated.phase.tasks).toHaveLength(2)
    expect(repeated.gaps).toContain(
      'Reviewer repeated existing task "Complete the market assessment"; no new task was added.',
    )
  })
  it('blocks repeated successful side effects but permits a read-only catalog verification', () => {
    const completedPlan: Plan = {
      ...plan,
      phases: [{
        ...phase,
        tasks: [{
          ...task,
          status: 'completed',
          requiredActions: [{ toolId: '__create_tool', outcome: 'success' }],
        }],
      }],
    }
    const repeatedCreation = applyPhaseReview(completedPlan, phase.id, {
      satisfied: false,
      gaps: ['The catalog result needs verification.'],
      followUpTask: {
        title: 'Create another plugin',
        description: 'Create a replacement plugin.',
        agentRole: 'plugin-developer',
        systemPrompt: 'Call __create_tool to create the replacement.',
        expectedArtifacts: [],
        requiredActions: [{ toolId: '__create_tool', outcome: 'success' }],
      },
    })
    const catalogVerification = applyPhaseReview(completedPlan, phase.id, {
      satisfied: false,
      gaps: ['The catalog result needs verification.'],
      followUpTask: {
        title: 'Verify the plugin catalog',
        description: 'Read the catalog to verify the requested plugin schema.',
        agentRole: 'plugin-developer',
        systemPrompt: 'Call __list_tools to verify the requested plugin schema.',
        expectedArtifacts: ['plugin_verification_result'],
        requiredActions: [{ toolId: '__list_tools', outcome: 'success' }],
      },
    })

    expect(repeatedCreation.amendment).toBeUndefined()
    expect(repeatedCreation.gaps).toContain(
      'Reviewer proposed repeating successful side-effect action "__create_tool"; no new task was added.',
    )
    expect(catalogVerification.amendment?.requiredActions).toEqual([])
    expect(catalogVerification.amendment?.systemPrompt).toContain(
      'Use the outputs produced by task task-1, including research.md',
    )
  })
  it('leaves tool and action selection to the follow-up agent', () => {
    const applied = applyPhaseReview(plan, phase.id, {
      satisfied: false,
      gaps: ['A child calculation is missing.'],
      followUpTask: {
        title: 'Delegate the calculation',
        description: 'Ask a child Agent to calculate 29 times 41.',
        agentRole: 'delegation-agent',
        systemPrompt: 'Please delegate to a child Agent to calculate 29 times 41 using the calculate tool.',
        expectedArtifacts: [],
        requiredActions: [{ toolId: 'delegate', outcome: 'success' }],
      },
    })
    expect(applied.amendment?.requiredActions).toEqual([])
  })
  it('parses satisfied and incomplete phase reviews through a mission Agent', async () => {
    const reviewerAgentId = 'agent-mission-1-phase-reviewer'
    const reviewResponses = [
      { satisfied: true, gaps: [], followUpTask: null },
      {
        satisfied: false,
        gaps: ['The result needs verification.'],
        followUpTask: {
          title: 'Complete remaining mission actions',
          description: 'Delegate a child calculation, attempt the denied search, and recover from a calculator error.',
          agentRole: 'mission-agent',
          systemPrompt: 'Complete all remaining mission requirements including child agent delegation, search_web denial, and calculator error recovery.',
          expectedArtifacts: [],
          requiredActions: 'verify-sms-status',
        },
      },
    ]
    const taskRequests: Array<Record<string, unknown>> = []
    const complaints: Array<Record<string, unknown>> = []
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined

      if (url.endsWith(`/missions/mission-1/agents/${reviewerAgentId}`) && method === 'GET') {
        return jsonResponse({ ...agent, id: reviewerAgentId })
      }
      if (url.endsWith(`/missions/mission-1/agents/${reviewerAgentId}/start`)) {
        return jsonResponse({})
      }
      if (url.endsWith(`/missions/mission-1/agents/${reviewerAgentId}/tasks`) && method === 'POST') {
        taskRequests.push(body || {})
        return jsonResponse({ taskId: body?.taskId })
      }
      if (url.endsWith('/execute') && method === 'POST') {
        const response = reviewResponses.shift()
        return jsonResponse({
          status: 'completed',
          result: { output: JSON.stringify(response), requestId: `review-${reviewResponses.length}` },
        })
      }
      if (url.endsWith('/api/brain/complaint') && method === 'POST') {
        complaints.push(body || {})
        return jsonResponse({ recorded: true })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })
    const summaries = Array.from({ length: 12 }, (_, index) => ({
      taskId: `review-summary-${index}`,
      output: `Research complete ${index}.`,
      artifactNames: [`research-${index}.md`],
    }))

    await expect(runtime.reviewPhase('Understand the topic', plan, phase, summaries, 1))
      .resolves.toEqual({ satisfied: true, gaps: [] })
    await expect(runtime.reviewPhase('Understand the topic', plan, phase, summaries, 2))
      .resolves.toEqual({
        satisfied: false,
        gaps: ['The result needs verification.'],
        followUpTask: {
          title: 'Complete remaining mission actions',
          description: 'Delegate a child calculation, attempt the denied search, and recover from a calculator error.',
          agentRole: 'mission-agent',
          systemPrompt: 'Complete all remaining mission requirements including child agent delegation, search_web denial, and calculator error recovery.',
          expectedArtifacts: [],
          requiredActions: [],
        },
      })

    expect(taskRequests).toHaveLength(2)
    const firstTaskInput = taskRequests[0]?.input as { prompt: string; context: Record<string, unknown> }
    const secondTaskInput = taskRequests[1]?.input as { context: Record<string, unknown> }
    expect(firstTaskInput.prompt).toContain('"taskId":"review-summary-0"')
    expect(firstTaskInput.prompt).toContain('"taskId":"review-summary-11"')
    expect(firstTaskInput.prompt).toContain('Judge only actual task outputs and artifacts')
    expect(firstTaskInput.context.executionPolicy).toEqual(expect.objectContaining({
      maxBrainCalls: 4,
      maxActions: 0,
      maxCompletionTokens: 4_096,
      maxCompletionTokensPerCall: 2_048,
      maxDelegations: 0,
    }))
    expect(firstTaskInput.context[BRAIN_ROUTING_SESSION_CONTEXT_KEY])
      .toBe('mission-1:phase-review:phase-1:1')
    expect(secondTaskInput.context[BRAIN_ROUTING_SESSION_CONTEXT_KEY])
      .toBe('mission-1:phase-review:phase-1:2')
    expect(complaints).toHaveLength(0)
  })
  it('uses retry-scoped phase-review task and routing IDs', async () => {
    const reviewerAgentId = 'agent-mission-1-phase-reviewer'
    const taskRequests: Array<Record<string, unknown>> = []
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined

      if (url.endsWith(`/missions/mission-1/agents/${reviewerAgentId}`) && method === 'GET') {
        return jsonResponse({ ...agent, id: reviewerAgentId })
      }
      if (url.endsWith(`/missions/mission-1/agents/${reviewerAgentId}/start`)) {
        return jsonResponse({})
      }
      if (url.endsWith(`/missions/mission-1/agents/${reviewerAgentId}/tasks`) && method === 'POST') {
        taskRequests.push(body || {})
        return jsonResponse({ taskId: body?.taskId })
      }
      if (url.endsWith('/execute') && method === 'POST') {
        return jsonResponse({
          status: 'completed',
          result: { output: JSON.stringify({ satisfied: true, gaps: [] }), requestId: 'review-retry' },
        })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    })
    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      metadata: { retryCount: 4 },
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })

    await expect(runtime.reviewPhase('Understand the topic', plan, phase, [], 1))
      .resolves.toEqual({ satisfied: true, gaps: [] })

    expect(taskRequests[0]?.taskId).toBe('mission-1:phase-1:review-1:retry-4:attempt-1')
    const reviewInput = taskRequests[0]?.input as { context: Record<string, unknown> }
    expect(reviewInput.context[BRAIN_ROUTING_SESSION_CONTEXT_KEY])
      .toBe('mission-1:phase-review:phase-1:1:retry-4')
  })
});
