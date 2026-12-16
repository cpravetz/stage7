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

describe('MissionAgentRuntime', () => {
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
  it('gives the acceptance reviewer the later sections of a substantive deliverable', async () => {
    const review = jest.spyOn(BrainClient.prototype, 'complete')
      .mockResolvedValue({ value: { accepted: ['research.md'], rejected: [] } })
    const content = `${'Introduction. '.repeat(120)}\n## Fifth concept\nDetails for the fifth concept.`
    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith('/tasks')) return jsonResponse({ taskId: 'research' })
      if (url.endsWith('/execute')) return jsonResponse({
        status: 'completed', result: { output: `## research.md\n${content}` },
      })
      throw new Error(`Unexpected request: ${url}`)
    })
    const runtime = new MissionAgentRuntime({ missionId: 'mission-1', tenantId: 'tenant-1' })
    const result = await runtime.executePromptTask(agent.id, {
      taskId: 'research', type: 'researcher', prompt: 'List five concepts.', expectedArtifacts: ['research.md'],
    })
    expect(result.artifacts[0].content).toBe(content)
    expect(review.mock.calls[0][0].prompt).toContain('Details for the fifth concept.')
  })
  it('includes earlier user messages in the task prompt without replacing the original goal', async () => {
    const runtime = new MissionAgentRuntime({ missionId: 'mission-1', tenantId: 'tenant-1' })
    const execute = jest.spyOn(runtime, 'executePromptTask').mockResolvedValue({
      output: 'Done', artifacts: [], tokensUsed: 1,
    })
    await runtime.executeTask(agent.id, task, phase, plan, false, undefined, [], undefined, undefined,
      'Original goal', ['Use secret:service_key.', 'The setting is already configured.'])
    expect(execute.mock.calls[0][1].prompt).toContain('Original mission goal (authoritative scope): Original goal')
    expect(execute.mock.calls[0][1].prompt).toContain('Use secret:service_key.')
    expect(execute.mock.calls[0][1].prompt).toContain('The setting is already configured.')
  })
  it('resumes with the original user question and answer so the agent can continue without repeating it', async () => {
    const runtime = new MissionAgentRuntime({ missionId: 'mission-1', tenantId: 'tenant-1' })
    const execute = jest.spyOn(runtime, 'executePromptTask').mockResolvedValue({
      output: 'I recommend the strongest option based on the stated goals.',
      artifacts: [],
      tokensUsed: 1,
    })
    const previousQuestion = 'What type of online service business are you interested in?'
    const userResponse = 'You should decide what makes sense and choose what is most likely to succeed.'

    await runtime.executeTask(
      agent.id,
      { ...task },
      phase,
      plan,
      false,
      undefined,
      [],
      undefined,
      {
        response: userResponse,
        pendingInteraction: {
          kind: 'user_input',
          phaseId: phase.id,
          taskId: task.id,
          taskTitle: task.title,
          agentRole: task.agentRole,
          question: previousQuestion,
          resumeCount: 0,
        },
      },
      'Choose a business likely to succeed with minimal startup costs.',
    )

    const request = execute.mock.calls[0][1]
    expect(request.prompt).toContain(`The question you previously asked was: ${previousQuestion}`)
    expect(request.prompt).toContain(`The user's response to that interruption is: ${userResponse}`)
    expect(request.prompt).toContain('Do not repeat or rephrase the same question')
    expect(request.context).toMatchObject({
      priorUserQuestion: previousQuestion,
      priorUserResponse: userResponse,
    })
  })
  it('executes the mission task through the mission Agent Runtime without Assistant execution', async () => {
    const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = []
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      requests.push({ url, method, body })

      if (url.endsWith('/missions/mission-1/agents/agent-mission-1-researcher') && method === 'GET') {
        return jsonResponse(agent)
      }
      if (url.endsWith('/missions/mission-1/agents/agent-mission-1-researcher/start')) {
        return jsonResponse({})
      }
      if (url.endsWith('/tasks/mission-1:phase-1:task-1/execute')) {
        const submittedTask: AgentTask = {
          agentId: agent.id,
          taskId: 'mission-1:phase-1:task-1',
          type: 'researcher',
          input: {},
          priority: 1,
          status: 'completed',
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          result: {
            output: '## research.md\nResearch complete.',
            artifacts: [
              { name: 'research.md', type: 'text/markdown', content: 'Research complete.' },
              {
                name: 'audio.wav',
                type: 'application/octet-stream',
                mediaType: 'audio/wav',
                contentEncoding: 'base64',
                content: 'AAECAw==',
              },
            ],
            actionReceipts: [{ toolId: 'calculate', isError: false, content: '{"result":42}' }],
            tokensUsed: 19,
          },
        }
        return jsonResponse(submittedTask)
      }
      if (url.endsWith('/tasks')) {
        return jsonResponse({
          agentId: agent.id,
          taskId: 'mission-1:phase-1:task-1',
          type: body?.type,
          input: body?.input,
          priority: body?.priority,
          status: 'pending',
          createdAt: new Date().toISOString(),
        })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })
    const agentId = await runtime.getOrCreateAgent('researcher', task.systemPrompt)
    const dependencySummary = {
      taskId: 'source-task',
      output: 'The source task calculated 42.',
      artifactNames: ['answer.json'],
      artifacts: [{ name: 'answer.json', type: 'application/json', content: '{"result":42}' }],
    }
    const dependentTask = { ...task, dependsOnTaskIds: ['source-task'] }
    const result = await runtime.executeTask(
      agentId,
      dependentTask,
      phase,
      plan,
      true,
      DEFAULT_AGENT_EXECUTION_POLICY,
      [dependencySummary],
      'Use the steps already completed; do not repeat actions with side effects.',
      undefined,
      'Research the topic and produce research.md.',
    )

    expect(result.output).toBe('## research.md\nResearch complete.')
    expect(result.tokensUsed).toBe(19)
    expect(result.artifacts[0]?.name).toBe('research.md')
    expect(result.artifacts[0]?.content).toBe('Research complete.')
    expect(result.artifacts[1]).toMatchObject({
      name: 'audio.wav',
      mediaType: 'audio/wav',
      contentEncoding: 'base64',
      content: 'AAECAw==',
    })
    expect(result.artifacts[2]).toMatchObject({
      id: expect.stringMatching(/^artifact-/),
      name: 'system-action-receipts.json',
      type: 'evidence',
      content: JSON.stringify([{ toolId: 'calculate', isError: false, content: '{"result":42}', outcome: 'success' }]),
      purpose: 'execution-outcome',
      visibility: 'internal',
    })
    expect(result.actionReceipts).toEqual([
      { toolId: 'calculate', isError: false, content: '{"result":42}', outcome: 'success' },
    ])
    expect(createCompletedTaskSummary('task-1', result.output, result.artifacts).artifacts?.[0])
      .toMatchObject({
        name: 'system-action-receipts.json',
        content: JSON.stringify([{ toolId: 'calculate', isError: false, content: '{"result":42}', outcome: 'success' }]),
      })
    expect(createCompletedTaskSummary('task-1', result.output, result.artifacts).artifacts?.[2])
      .toMatchObject({
        name: 'audio.wav',
        content: undefined,
        contentOmitted: true,
        mediaType: 'audio/wav',
      })
    expect(requests.some((request) => request.url.includes('/api/workers/assistants/'))).toBe(false)
    expect(requests.find((request) => request.url.endsWith('/tasks'))?.body?.taskId).toBe('mission-1:phase-1:task-1')
    expect(requests.find((request) => request.url.endsWith('/tasks/mission-1:phase-1:task-1/execute'))?.body)
      .toMatchObject({
        retryGuidance: 'Use the steps already completed; do not repeat actions with side effects.',
      })

    const submittedInput = requests.find((request) => request.url.endsWith('/tasks'))?.body?.input as Record<string, unknown>
    expect(submittedInput.prompt).toContain(`Task Instructions: ${task.systemPrompt}`)
    expect(submittedInput.prompt).toContain('Original mission goal (authoritative scope): Research the topic and produce research.md.')
    expect(submittedInput.prompt).toContain('Completed dependency results')
    expect(submittedInput.prompt).toContain('The source task calculated 42.')
    expect(submittedInput.prompt).toContain('answer.json')
    expect(submittedInput.prompt).toContain('Do not return a plan, future-tense promises, placeholders, or substitute design/specification documents.')
    expect(
      (requests.find((request) => request.url.endsWith('/tasks'))?.body?.input as Record<string, unknown>)
        ?.context,
    ).toMatchObject({
      executionPolicy: DEFAULT_AGENT_EXECUTION_POLICY,
      [BRAIN_ROUTING_SESSION_CONTEXT_KEY]: 'mission-1:task:phase-1:task-1',
    })
    expect(requests.find((request) => request.url.endsWith('/tasks/mission-1:phase-1:task-1/execute'))?.body)
      .toEqual({
        requireCompletedReceipt: true,
        retryGuidance: 'Use the steps already completed; do not repeat actions with side effects.',
      })

    // Submit, execute, and the artifact acceptance review of the produced
    // deliverable; no worker/assistant discovery calls are expected.
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })
  it('parses structured credential questions into resumable mission interruptions', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/tasks')) {
        return jsonResponse({
          agentId: agent.id,
          taskId: 'mission-1:credential-task',
          type: 'researcher',
          input: {},
          priority: 1,
          status: 'pending',
          createdAt: new Date().toISOString(),
        })
      }
      if (url.endsWith('/tasks/mission-1:credential-task/execute')) {
        return jsonResponse({
          taskId: 'mission-1:credential-task',
          status: 'completed',
          result: {
            output: '__ASK_USER__:{"question":"[secret:tool-credentials] Provide the API token.","credentialRequest":{"executionId":"exec-1","toolId":"protected-api","toolName":"Protected API","missingCredentials":[{"key":"apiToken","label":"API token"}]}}',
            actionReceipts: [{
              toolId: 'protected-api',
              isError: true,
              content: 'credential request',
              outcome: 'question_asked',
              actionKey: 'a'.repeat(64),
            }],
          },
        })
      }
      throw new Error(`Unexpected request: ${String(init?.method || 'GET')} ${url}`)
    })
    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })

    const result = await runtime.executePromptTask(agent.id, {
      taskId: 'mission-1:credential-task',
      type: 'researcher',
      prompt: 'Complete the protected operation.',
      expectedArtifacts: ['must-not-be-required-during-interruption.md'],
    })

    expect(result.interruption).toMatchObject({
      kind: 'user_input',
      question: '[secret:tool-credentials] Provide the API token.',
      credentialRequest: {
        executionId: 'exec-1',
        toolId: 'protected-api',
        toolName: 'Protected API',
      },
    })
    expect(result.output).toContain('__ASK_USER__')
    expect(result.artifacts).toEqual([
      expect.objectContaining({ name: 'system-action-receipts.json', purpose: 'execution-outcome' }),
    ])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
  it('preserves task output when a planned artifact is missing for phase-level recovery', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method || 'GET'
      if (url.endsWith(`/missions/mission-1/agents/${agent.id}`) && method === 'GET') {
        return jsonResponse(agent)
      }
      if (url.endsWith(`/missions/mission-1/agents/${agent.id}/start`)) return jsonResponse({})
      if (url.endsWith('/tasks') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return jsonResponse({
          agentId: agent.id,
          taskId: 'mission-1:phase-1:task-1',
          type: 'researcher',
          input: body.input,
          priority: 1,
          status: 'pending',
          createdAt: new Date().toISOString(),
        })
      }
      if (url.endsWith('/tasks/mission-1:phase-1:task-1/execute')) {
        return jsonResponse({
          agentId: agent.id,
          taskId: 'mission-1:phase-1:task-1',
          type: 'researcher',
          input: {},
          priority: 1,
          status: 'completed',
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          result: { output: 'Research complete.', artifacts: [], tokensUsed: 19 },
        })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    })

    const runtime = new MissionAgentRuntime({
      missionId: 'mission-1',
      tenantId: 'tenant-1',
      agentRuntimeUrl: 'http://agent-runtime:3400',
    })
    const agentId = await runtime.getOrCreateAgent('researcher', task.systemPrompt)

    await expect(runtime.executeTask(agentId, task, phase, plan))
      .resolves.toEqual(expect.objectContaining({ output: 'Research complete.' }))
  })
});
