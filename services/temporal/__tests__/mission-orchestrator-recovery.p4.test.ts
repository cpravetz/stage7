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

describe('MissionOrchestrator checkpoint recovery (part 4)', () => {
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
  it('treats only completed tasks as satisfied dependencies; independent tasks can progress', () => {
    const summaries = [{ taskId: 'task-independent' }]
    expect(completedTaskIdsWithSummaries(
      ['task-independent', 'task-dependent'],
      summaries,
    )).toEqual(['task-independent'])
  })
  it('reruns a dependency that completed without its declared artifact before running the dependent task', async () => {
    const plan: Plan = {
      summary: 'Produce then consume a report', estimatedDuration: 'short', estimatedCost: 'low',
      requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [],
      phases: [{
        id: 'phase-1', name: 'Work', goal: 'Produce and consume a report', requiresApproval: false, status: 'pending',
        tasks: [
          { id: 'task-1', title: 'Produce report', description: 'Produce report.md', agentRole: 'worker',
            systemPrompt: 'Produce the report.', expectedArtifacts: ['report.md'], status: 'pending', artifacts: [] },
          { id: 'task-2', title: 'Consume report', description: 'Consume report.md', agentRole: 'worker',
            systemPrompt: 'Consume the report.', dependsOnTaskIds: ['task-1'], expectedArtifacts: [], status: 'pending', artifacts: [] },
        ],
      }],
    }
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse())
    jest.spyOn(MissionAgentRuntime.prototype, 'getOrCreateAgent').mockResolvedValue('agent-worker')
    let task1Runs = 0
    const execute = jest.spyOn(MissionAgentRuntime.prototype, 'executeTask').mockImplementation(async (_agent, task) => {
      if (task.id === 'task-1') {
        task1Runs++
        return task1Runs === 1
          ? { output: 'Done', artifacts: [{ name: 'notes.txt', type: 'document', content: 'notes' }], tokensUsed: 0 }
          : { output: 'Done', artifacts: [{ name: 'report.md', type: 'document', content: 'the full report' }], tokensUsed: 0 }
      }
      return { output: 'Consumed', artifacts: [], tokensUsed: 0 }
    })
    jest.spyOn(MissionAgentRuntime.prototype, 'stopAllAgents').mockResolvedValue()
    jest.spyOn(MissionAgentRuntime.prototype, 'reviewPhase').mockResolvedValue({ satisfied: true, gaps: [] })
    jest.spyOn(MissionAgentRuntime.prototype, 'reviewMissionCompletion').mockResolvedValue({ satisfied: true, gaps: [] })
    const broadcast = jest.fn().mockResolvedValue(undefined)

    const result = await new MissionOrchestrator().run({
      missionId: 'missing-input', prompt: 'Produce and consume a report', tenantId: 'tenant-1',
      persistenceUrl: 'http://artifacts', gatewayUrl: 'http://gateway',
      broadcast, broadcastAll: jest.fn().mockResolvedValue(undefined), waitForApproval: jest.fn(),
      resumePlan: plan,
    })

    // The prerequisite ran twice: once completing without the artifact, once
    // reopened to produce the missing report.md.
    expect(task1Runs).toBe(2)
    const task1Calls = execute.mock.calls.filter((call) => call[1].id === 'task-1')
    expect(task1Calls[0]?.[7]).toBeUndefined()
    expect(task1Calls[1]?.[7]).toContain('report.md')
    // The dependent ran exactly once, only after the artifact existed.
    expect(execute.mock.calls.filter((call) => call[1].id === 'task-2')).toHaveLength(1)
    expect(result.outputs.status).toBe('completed')
    expect(result.plan.phases[0]?.tasks.find((t) => t.id === 'task-1')?.status).toBe('completed')
  })
  it('does not rerun a dependency more than the bounded number of times when the artifact never appears', async () => {
    const plan: Plan = {
      summary: 'Produce then consume a report', estimatedDuration: 'short', estimatedCost: 'low',
      requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [],
      phases: [{
        id: 'phase-1', name: 'Work', goal: 'Produce and consume a report', requiresApproval: false, status: 'pending',
        tasks: [
          { id: 'task-1', title: 'Produce report', description: 'Produce report.md', agentRole: 'worker',
            systemPrompt: 'Produce the report.', expectedArtifacts: ['report.md'], status: 'pending', artifacts: [] },
          { id: 'task-2', title: 'Consume report', description: 'Consume report.md', agentRole: 'worker',
            systemPrompt: 'Consume the report.', dependsOnTaskIds: ['task-1'], expectedArtifacts: [], status: 'pending', artifacts: [] },
        ],
      }],
    }
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse())
    jest.spyOn(MissionAgentRuntime.prototype, 'getOrCreateAgent').mockResolvedValue('agent-worker')
    let task1Runs = 0
    const execute = jest.spyOn(MissionAgentRuntime.prototype, 'executeTask').mockImplementation(async (_agent, task) => {
      if (task.id === 'task-1') {
        task1Runs++
        // Never produces report.md.
        return { output: 'Done', artifacts: [{ name: 'notes.txt', type: 'document', content: 'notes' }], tokensUsed: 0 }
      }
      return { output: 'Consumed', artifacts: [], tokensUsed: 0 }
    })
    jest.spyOn(MissionAgentRuntime.prototype, 'stopAllAgents').mockResolvedValue()
    jest.spyOn(MissionAgentRuntime.prototype, 'reviewPhase').mockResolvedValue({ satisfied: false, gaps: ['report.md missing'] })
    const orchestrator = new MissionOrchestrator()
    jest.spyOn(orchestrator, 'evaluateMissionCompletion').mockResolvedValue({ satisfied: false, gaps: ['report.md missing'] })

    const result = await orchestrator.run({
      missionId: 'missing-input-exhausted', prompt: 'Produce and consume a report', tenantId: 'tenant-1',
      persistenceUrl: 'http://artifacts', gatewayUrl: 'http://gateway',
      broadcast: jest.fn().mockResolvedValue(undefined), broadcastAll: jest.fn().mockResolvedValue(undefined),
      waitForApproval: jest.fn(), resumePlan: plan,
    })

    // 1 original run + MAX_DEPENDENCY_INPUT_RERUNS (2) reruns, then it stops.
    expect(task1Runs).toBe(3)
    // The dependent never ran because its input was never produced.
    expect(execute.mock.calls.filter((call) => call[1].id === 'task-2')).toHaveLength(0)
    expect(result.outputs.status).not.toBe('completed')
  })
});
