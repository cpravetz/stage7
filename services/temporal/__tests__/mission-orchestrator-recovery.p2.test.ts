import { MissionOrchestrator } from '../src/planner/MissionOrchestrator'
import { MissionContext } from '../src/planner/MissionOrchestrator'
import { Plan } from '@stage7/shared'
import { MISSION_TASK_EXECUTION_POLICY, MissionAgentRuntime } from '../src/agent/MissionAgentRuntime'
import type { MissionActivityCheckpoint } from '../src/types/workflow'
import { completedTaskIdsWithSummaries } from '../src/types/workflow'
import { dependencyArtifactGaps, extractArtifacts, missingDependencyInputs, missingExpectedArtifacts } from '../src/agent/TaskResultParser'
import { MissionCompletedListener } from '../src/listeners/MissionCompletedListener'

function jsonResponse(body: unknown = {}): Response {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response
}

/**
 * Two things changed under these recovery tests and both are stitched here so
 * the tests keep asserting on recovery behaviour rather than on plumbing:
 *
 * 1. The Mission Planner now decides `load_existing` vs `regenerate_plan`
 *    (`evaluatePlanLoad`) instead of silently reusing a resume/checkpoint plan.
 *    A test that supplies a plan means "keep this plan" unless it stubs the
 *    decision itself.
 * 2. Task execution moved from `executeTask` to `executePromptTask`, so a test
 *    still stubbing `executeTask` is routed through to it.
 *
 * Tests that mock `executePromptTask` or `evaluatePlanLoad` directly are
 * unaffected: their own spies are installed later and take precedence.
 */
beforeEach(() => {
  const originalPrompt = MissionAgentRuntime.prototype.executePromptTask;
  jest.spyOn(MissionAgentRuntime.prototype, 'executePromptTask').mockImplementation(async function (
    this: MissionAgentRuntime,
    agentId: string,
    request: any,
  ) {
    const stub = MissionAgentRuntime.prototype.executeTask as unknown as
      | { getMockImplementation?: () => ((...a: unknown[]) => unknown) | undefined }
      | undefined;
    if (stub && typeof stub.getMockImplementation === 'function' && stub.getMockImplementation()) {
      return (await (MissionAgentRuntime.prototype.executeTask as any)(agentId, request)) as never;
    }
    return originalPrompt.call(this, agentId, request);
  });

  const originalEvaluate = MissionAgentRuntime.prototype.evaluatePlanLoad;
  jest.spyOn(MissionAgentRuntime.prototype, 'evaluatePlanLoad').mockImplementation(async function (
    this: MissionAgentRuntime,
    params: any,
  ) {
    const candidate = params?.existingPlan ?? params?.checkpointPlan;
    if (candidate) {
      return {
        loadExisting: true,
        plan: candidate,
        disposition: 'load_existing' as const,
        taskId: undefined,
        response: undefined,
        reason: 'test: keep the supplied plan',
      };
    }
    return originalEvaluate.call(this, params);
  });
});

describe('MissionOrchestrator checkpoint recovery (part 2)', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })
  it.each([
    { name: 'stagnant gaps', changingGaps: false, attempts: 3 },
    { name: 'changing gaps', changingGaps: true, attempts: 3 },
  ])('pauses recovery for $name without reporting completion', async ({ changingGaps, attempts }) => {
    const plan: Plan = {
      summary: 'Complete the work',
      estimatedDuration: 'short',
      estimatedCost: 'low',
      requiresClarification: false,
      clarificationQuestions: [],
      clarificationAnswers: [],
      phases: [{
        id: 'phase-1', name: 'Execution', goal: 'Complete the work',
        requiresApproval: false, status: 'completed',
        tasks: [{
          id: 'task-1', title: 'Work', description: 'Work', agentRole: 'worker',
          systemPrompt: 'Work', expectedArtifacts: [], status: 'completed', artifacts: [], output: 'Done',
        }],
      }],
    }
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse())
    jest.spyOn(MissionAgentRuntime.prototype, 'getOrCreateAgent').mockResolvedValue('agent-worker')
    const execute = jest.spyOn(MissionAgentRuntime.prototype, 'executeTask')
      .mockResolvedValue({ output: 'No improvement', artifacts: [], tokensUsed: 0 })
    jest.spyOn(MissionAgentRuntime.prototype, 'stopAllAgents').mockResolvedValue()
    const completionListener = jest.spyOn(MissionCompletedListener.prototype, 'onMissionCompleted')
    const orchestrator = new MissionOrchestrator()
    let reviews = 0
    jest.spyOn(orchestrator, 'evaluateMissionCompletion').mockImplementation(async () => ({
      satisfied: false,
      gaps: [changingGaps ? `Unresolved gap ${++reviews}` : 'The outcome is still missing'],
    }))
    const broadcast = jest.fn().mockResolvedValue(undefined)

    const result = await orchestrator.run({
      missionId: 'stagnant', prompt: 'Complete the work', tenantId: 'tenant-1',
      persistenceUrl: 'http://artifacts', gatewayUrl: 'http://gateway',
      broadcast, broadcastAll: jest.fn().mockResolvedValue(undefined), waitForApproval: jest.fn(),
      resumeCheckpoint: {
        version: 1, plan, completedPhases: ['phase-1'],
        completedTasks: [{ phaseId: 'phase-1', taskId: 'task-1' }],
      },
    })

    const recoveryCalls = execute.mock.calls.filter((call) => call[1].id.includes('-mission-recovery-'))
    expect(recoveryCalls).toHaveLength(attempts)
    expect(result.outputs.status).toBe('incomplete')
    expect(result.outputs.gaps).toEqual([changingGaps ? 'Unresolved gap 4' : 'The outcome is still missing'])
    expect(result.outputs.reason).toContain('several approaches')
    expect(completionListener).not.toHaveBeenCalled()
    expect(broadcast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'mission_completed' }))
  })
  describe('missing dependency input', () => {
    it('reports a declared artifact as missing when the produced artifact has no usable content', () => {
      expect(missingExpectedArtifacts(
        [{ name: 'report.md', type: 'document', content: '   ' }],
        ['report.md'],
      )).toEqual(['report.md'])
      expect(missingExpectedArtifacts(
        [{ name: 'report.md', type: 'document', content: 'the full report' }],
        ['report.md'],
      )).toEqual([])
      // An internal execution-outcome artifact never satisfies a deliverable.
      expect(missingExpectedArtifacts(
        [{ name: 'report.md', type: 'document', content: '{}', purpose: 'execution-outcome' }],
        ['report.md'],
      )).toEqual(['report.md'])
    })

    it('treats a dependency with no declared artifacts as having no missing input', () => {
      const dependency = { id: 'task-1', artifacts: [], expectedArtifacts: [] } as any
      expect(dependencyArtifactGaps(dependency)).toEqual([])
    })

    it('flags a completed dependency that did not produce its declared artifact', () => {
      const dependency = { id: 'task-1', status: 'completed', expectedArtifacts: ['report.md'], artifacts: [{ name: 'notes.txt', content: 'notes' }] } as any
      const task = { id: 'task-2', dependsOnTaskIds: ['task-1'] } as any
      const byId = new Map([['task-1', dependency]])
      expect(missingDependencyInputs(task, byId)).toEqual([
        { dependencyTaskId: 'task-1', missingArtifacts: ['report.md'] },
      ])
    })
  })
  it('turns a checkpointed clarification into an autonomous recovery task', async () => {
    const plan: Plan = {
      summary: 'Clarify the requested outcome',
      estimatedDuration: 'short',
      estimatedCost: 'low',
      requiresClarification: true,
      clarificationQuestions: ['Which environment should be targeted?'],
      clarificationAnswers: [],
      phases: [],
    }
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse())
    const onCheckpoint = jest.fn()
    jest.spyOn(MissionAgentRuntime.prototype, 'getOrCreateAgent').mockResolvedValue('agent-worker')
    jest.spyOn(MissionAgentRuntime.prototype, 'executePromptTask').mockResolvedValue({
      output: JSON.stringify({
        summary: 'Deploy the application',
        estimatedDuration: 'short',
        estimatedCost: 'low',
        requiresClarification: false,
        clarificationQuestions: [],
        clarificationAnswers: [],
        phases: [{
          id: 'phase-1',
          name: 'Deploy',
          goal: 'Deploy the application',
          requiresApproval: false,
          status: 'pending',
          tasks: [{
            id: 'phase-1-task-1',
            title: 'Deploy the application',
            description: 'Deploy the application.',
            agentRole: 'assistant',
            systemPrompt: 'Deploy the application.',
            dependsOnTaskIds: [],
            expectedArtifacts: [],
            requiredActions: [],
            status: 'pending',
            artifacts: [],
          }],
        }],
      }),
      requestId: 'planner-request',
      artifacts: [],
      tokensUsed: 1,
    })
    jest.spyOn(MissionAgentRuntime.prototype, 'executeTask').mockResolvedValue({
      output: 'The available context was used to complete the requested outcome.',
      artifacts: [],
      tokensUsed: 1,
    })
    jest.spyOn(MissionAgentRuntime.prototype, 'reviewPhase').mockResolvedValue({ satisfied: true, gaps: [] })
    jest.spyOn(MissionAgentRuntime.prototype, 'reviewMissionCompletion').mockResolvedValue({ satisfied: true, gaps: [] })
    const context: MissionContext = {
      missionId: 'mission-recovery',
      prompt: 'Deploy the application',
      tenantId: 'tenant-1',
      persistenceUrl: 'http://artifacts',
      gatewayUrl: 'http://gateway',
      broadcast: jest.fn().mockResolvedValue(undefined),
      broadcastAll: jest.fn().mockResolvedValue(undefined),
      waitForApproval: jest.fn(),
      resumePlan: plan,
      onCheckpoint,
    }

    const result = await new MissionOrchestrator().run(context)

    expect(result.outputs.status).toBe('completed')
    expect(result.plan.requiresClarification).toBe(false)
    expect(result.plan.clarificationQuestions).toEqual([])
    expect(result.plan.phases).toHaveLength(1)
    expect(onCheckpoint).toHaveBeenCalledWith(expect.objectContaining({
      version: 1,
      completedPhases: ['phase-1'],
    }))
    expect(fetchMock).toHaveBeenCalled()
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/missions/mission-recovery/plan'))).toBe(true)
  })
  it('reuses completed task results from the activity checkpoint instead of executing them again', async () => {
    const plan: Plan = {
      summary: 'Produce an answer',
      estimatedDuration: 'short',
      estimatedCost: 'low',
      requiresClarification: false,
      clarificationQuestions: [],
      clarificationAnswers: [],
      phases: [{
        id: 'phase-1',
        name: 'Answer',
        goal: 'Produce a concise answer',
        requiresApproval: false,
        status: 'in_progress',
        tasks: [{
          id: 'task-1',
          title: 'Write the answer',
          description: 'Write the requested answer.',
          agentRole: 'writer',
          systemPrompt: 'Write clearly.',
          expectedArtifacts: ['answer.md'],
          status: 'pending',
          artifacts: [],
        }],
      }],
    }
    const taskResult = {
      output: 'The answer is ready.',
      artifacts: [{ name: 'answer.md', type: 'document', content: 'The answer is ready.' }],
      tokensUsed: 13,
    }
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      return jsonResponse()
    })
    const getAgent = jest.spyOn(MissionAgentRuntime.prototype, 'getOrCreateAgent')
      .mockResolvedValue('agent-writer')
    const executeTask = jest.spyOn(MissionAgentRuntime.prototype, 'executeTask')
      .mockResolvedValue(taskResult)
    const reviewPhase = jest.spyOn(MissionAgentRuntime.prototype, 'reviewPhase')
      .mockResolvedValue({ satisfied: true, gaps: [] })
    const reviewMissionCompletion = jest.spyOn(MissionAgentRuntime.prototype, 'reviewMissionCompletion')
      .mockResolvedValue({ satisfied: true, gaps: [] })
    const onCheckpoint = jest.fn()
    const broadcast = jest.fn().mockResolvedValue(undefined)
    const context: MissionContext = {
      missionId: 'mission-recovery',
      prompt: 'Write an answer',
      tenantId: 'tenant-1',
      persistenceUrl: 'http://artifacts',
      gatewayUrl: 'http://gateway',
      broadcast,
      broadcastAll: jest.fn().mockResolvedValue(undefined),
      waitForApproval: jest.fn(),
      resumeCheckpoint: {
        version: 1,
        plan,
        completedTasks: [{ phaseId: 'phase-1', taskId: 'task-1' }],
        completedPhases: [],
      },
      onCheckpoint,
    }

    const result = await new MissionOrchestrator().run(context)

    expect(result.outputs.status).toBe('completed')
    expect(result.outputs.phases[0].tasks[0].artifacts).toEqual(taskResult.artifacts)
    expect(result.plan.phases[0]?.status).toBe('completed')
    expect(result.plan.phases[0]?.tasks[0]).toMatchObject({
      status: 'completed',
      output: taskResult.output,
      artifacts: taskResult.artifacts,
    })
    // Missions execute with one shared Agent rather than a separate Agent per
    // task role; the checkpoint reuses that Agent instead of re-registering one.
    expect(getAgent).toHaveBeenCalledTimes(1)
    expect(getAgent).toHaveBeenCalledWith('mission-executor', expect.stringContaining('mission execution agent'))
    expect(reviewPhase).toHaveBeenCalledTimes(1)
    expect(reviewMissionCompletion).toHaveBeenCalledWith(
      context.prompt,
      plan.summary,
      expect.arrayContaining([
        expect.objectContaining({
          taskId: 'task-1',
          artifactNames: ['answer.md'],
        }),
      ]),
    )
    expect(executeTask).toHaveBeenCalledWith(
      'agent-writer',
      plan.phases[0]!.tasks[0]!,
      plan.phases[0]!,
      plan,
      true,
      MISSION_TASK_EXECUTION_POLICY,
      [],
      undefined,
      undefined,
      'Write an answer',
      undefined,
    )
    expect(onCheckpoint).toHaveBeenCalledWith(expect.objectContaining({
      completedTasks: [{ phaseId: 'phase-1', taskId: 'task-1' }],
      completedPhases: ['phase-1'],
    }))
    expect(fetchMock).toHaveBeenCalledWith(
      'http://artifacts/api/artifacts/missions/mission-recovery/tasks/task-1',
      expect.objectContaining({
        method: 'PUT',
        body: expect.stringContaining('"status":"completed"'),
      }),
    )
    expect(broadcast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'task_completed' }))
  })
  it('checks mission control after persisting the current task and before starting the next task', async () => {
    const plan: Plan = {
      summary: 'Complete two dependent tasks',
      estimatedDuration: 'short',
      estimatedCost: 'low',
      requiresClarification: false,
      clarificationQuestions: [],
      clarificationAnswers: [],
      phases: [{
        id: 'phase-1',
        name: 'Execution',
        goal: 'Complete both tasks',
        requiresApproval: false,
        status: 'in_progress',
        tasks: [
          {
            id: 'task-1',
            title: 'First task',
            description: 'Complete the first task.',
            agentRole: 'worker',
            systemPrompt: 'Complete the task.',
            expectedArtifacts: [],
            status: 'pending',
            artifacts: [],
          },
          {
            id: 'task-2',
            title: 'Second task',
            description: 'Complete the second task.',
            agentRole: 'worker',
            systemPrompt: 'Complete the task.',
            expectedArtifacts: [],
            dependsOnTaskIds: ['task-1'],
            status: 'pending',
            artifacts: [],
          },
        ],
      }],
    }
    let firstTaskPersisted = false
    let controlChecks = 0
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      if (
        String(input).endsWith('/tasks/task-1')
        && init?.method === 'PUT'
        && String(init.body).includes('"status":"completed"')
      ) {
        firstTaskPersisted = true
      }
      return jsonResponse()
    })
    const executeTask = jest.spyOn(MissionAgentRuntime.prototype, 'executeTask')
      .mockResolvedValue({ output: 'done', artifacts: [], tokensUsed: 0 })
    jest.spyOn(MissionAgentRuntime.prototype, 'getOrCreateAgent').mockResolvedValue('agent-worker')
    const controlCheckpoint = jest.fn(async () => {
      controlChecks++
      if (controlChecks === 3) {
        expect(firstTaskPersisted).toBe(true)
        throw new Error('pause requested at safe checkpoint')
      }
    })

    const context: MissionContext = {
      missionId: 'mission-pause-boundary',
      prompt: 'Complete both tasks',
      tenantId: 'tenant-1',
      persistenceUrl: 'http://artifacts',
      gatewayUrl: 'http://gateway',
      broadcast: jest.fn().mockResolvedValue(undefined),
      broadcastAll: jest.fn().mockResolvedValue(undefined),
      waitForApproval: jest.fn(),
      resumePlan: plan,
      controlCheckpoint,
    }

    await expect(new MissionOrchestrator().run(context)).rejects.toThrow('pause requested at safe checkpoint')

    expect(firstTaskPersisted).toBe(true)
    expect(executeTask).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      'http://artifacts/api/artifacts/missions/mission-pause-boundary/tasks/task-1',
      expect.objectContaining({ method: 'PUT', body: expect.stringContaining('"status":"completed"') }),
    )
  })
});
