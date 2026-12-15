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

describe('MissionOrchestrator checkpoint recovery', () => {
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
  it('retains internal headings within each named deliverable', () => {
    const artifacts = extractArtifacts(
      '## brief.txt\nSummary\n## Findings\nFive concepts.\n## analysis.txt\n## Ranking\nThree candidates.',
      ['brief.txt', 'analysis.txt'],
    )
    expect(artifacts.map(({ name, content }) => ({ name, content }))).toEqual([
      { name: 'brief.txt', content: 'Summary\n## Findings\nFive concepts.' },
      { name: 'analysis.txt', content: '## Ranking\nThree candidates.' },
    ])
  })
  it('only makes recovery tasks depend on task results that are available', () => {
    expect(completedTaskIdsWithSummaries(
      ['task-complete', 'task-pending', 'task-failed-without-output'],
      [{ taskId: 'task-complete' }],
    )).toEqual(['task-complete'])
  })
  it('does not execute a normal dependent task after an incomplete prerequisite', async () => {
    const plan: Plan = {
      summary: 'Complete dependent work', estimatedDuration: 'short', estimatedCost: 'low',
      requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [],
      phases: [{
        id: 'phase-1', name: 'Work', goal: 'Complete work', requiresApproval: false, status: 'pending',
        tasks: [
          { id: 'task-1', title: 'Prerequisite', description: 'First', agentRole: 'worker',
            systemPrompt: 'First', expectedArtifacts: [], status: 'pending', artifacts: [] },
          { id: 'task-2', title: 'Dependent', description: 'Second', agentRole: 'worker',
            systemPrompt: 'Second', dependsOnTaskIds: ['task-1'], expectedArtifacts: [], status: 'pending', artifacts: [] },
        ],
      }],
    }
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse())
    jest.spyOn(MissionAgentRuntime.prototype, 'getOrCreateAgent').mockResolvedValue('agent-worker')
    const execute = jest.spyOn(MissionAgentRuntime.prototype, 'executeTask')
      .mockResolvedValue({ output: 'Not completed', incompleteReason: 'Blocked', artifacts: [], tokensUsed: 0 })
    let dependentBlocked = false
    const broadcast = jest.fn(async (event: { type: string; data?: any }) => {
      if (event.type === 'task_failed' && event.data?.taskId === 'task-2') dependentBlocked = true
    })
    await expect(new MissionOrchestrator().run({
      missionId: 'dependency-blocked', prompt: 'Complete dependent work',
      persistenceUrl: 'http://artifacts', gatewayUrl: 'http://gateway',
      broadcast, broadcastAll: jest.fn().mockResolvedValue(undefined), waitForApproval: jest.fn(),
      resumePlan: plan,
      controlCheckpoint: async () => { if (dependentBlocked) throw new Error('test checkpoint'); },
    })).rejects.toThrow('test checkpoint')
    expect(dependentBlocked).toBe(true)
    expect(execute.mock.calls.every((call) => call[1].id === 'task-1')).toBe(true)
  })
  it('stops phase recovery when a task has an uncertain action outcome', async () => {
    const plan: Plan = {
      summary: 'Send a message', estimatedDuration: 'short', estimatedCost: 'low',
      requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [],
      phases: [{
        id: 'phase-1', name: 'Send', goal: 'Send', requiresApproval: false, status: 'pending',
        tasks: [{
          id: 'task-1', title: 'Send', description: 'Send a message', agentRole: 'worker',
          systemPrompt: 'Send', expectedArtifacts: [], status: 'pending', artifacts: [],
        }],
      }],
    }
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse())
    jest.spyOn(MissionAgentRuntime.prototype, 'getOrCreateAgent').mockResolvedValue('agent-worker')
    jest.spyOn(MissionAgentRuntime.prototype, 'stopAllAgents').mockResolvedValue()
    const execute = jest.spyOn(MissionAgentRuntime.prototype, 'executeTask').mockResolvedValue({
      output: '', incompleteReason: 'The send outcome is uncertain; reconcile it.',
      artifacts: [], tokensUsed: 0,
    })
    const review = jest.spyOn(MissionAgentRuntime.prototype, 'reviewPhase')
    const result = await new MissionOrchestrator().run({
      missionId: 'uncertain-send', prompt: 'Send a message',
      persistenceUrl: 'http://artifacts', gatewayUrl: 'http://gateway',
      broadcast: jest.fn().mockResolvedValue(undefined), broadcastAll: jest.fn().mockResolvedValue(undefined),
      waitForApproval: jest.fn(), resumePlan: plan,
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(review).not.toHaveBeenCalled()
    expect(result.outputs.status).toBe('incomplete')
    expect(result.outputs.gaps).toEqual([expect.stringContaining('uncertain')])
  })
  it('reports a long-running task without requesting user input', async () => {
    jest.useFakeTimers()
    try {
      const plan: Plan = {
        summary: 'Work', estimatedDuration: 'short', estimatedCost: 'low',
        requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [],
        phases: [{
          id: 'phase-1', name: 'Work', goal: 'Work', requiresApproval: false, status: 'pending',
          tasks: [{ id: 'task-1', title: 'Work', description: 'Work', agentRole: 'worker',
            systemPrompt: 'Work', expectedArtifacts: [], status: 'pending', artifacts: [] }],
        }],
      }
      jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse())
      jest.spyOn(MissionAgentRuntime.prototype, 'getOrCreateAgent').mockResolvedValue('agent-worker')
      jest.spyOn(MissionAgentRuntime.prototype, 'reviewPhase').mockResolvedValue({ satisfied: true, gaps: [] })
      jest.spyOn(MissionAgentRuntime.prototype, 'stopAllAgents').mockResolvedValue()
      let finish!: (value: { output: string; artifacts: []; tokensUsed: number }) => void
      let notifyStarted!: () => void
      const started = new Promise<void>((resolve) => { notifyStarted = resolve })
      jest.spyOn(MissionAgentRuntime.prototype, 'executeTask').mockImplementation(() => {
        notifyStarted()
        return new Promise((resolve) => { finish = resolve })
      })
      const orchestrator = new MissionOrchestrator()
      jest.spyOn(orchestrator, 'evaluateMissionCompletion').mockResolvedValue({ satisfied: true, gaps: [] })
      const broadcastAll = jest.fn().mockResolvedValue(undefined)
      const running = orchestrator.run({
        missionId: 'running-status', prompt: 'Work', persistenceUrl: 'http://artifacts', gatewayUrl: 'http://gateway',
        broadcast: jest.fn().mockResolvedValue(undefined), broadcastAll, waitForApproval: jest.fn(), resumePlan: plan,
      })
      await started
      await jest.advanceTimersByTimeAsync(60_000)
      expect(broadcastAll).toHaveBeenCalledWith(expect.objectContaining({
        type: 'monologue',
        data: expect.objectContaining({ taskId: 'task-1', status: 'running', kind: 'waiting_for_agent_runtime' }),
      }))
      finish({ output: 'Done', artifacts: [], tokensUsed: 0 })
      await running
    } finally {
      jest.useRealTimers()
    }
  })
  it('does not abort a mission when the completion reviewer cannot produce a valid verdict', async () => {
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
    const review = jest.spyOn(orchestrator, 'evaluateMissionCompletion').mockResolvedValue({
      satisfied: false,
      gaps: ['Mission completion could not be verified: the reviewer did not identify a task-specific unmet requirement after 3 attempts.'],
      verificationFailed: true,
    })
    const broadcast = jest.fn().mockResolvedValue(undefined)

    const result = await orchestrator.run({
      missionId: 'verification-failed', prompt: 'Complete the work', tenantId: 'tenant-1',
      persistenceUrl: 'http://artifacts', gatewayUrl: 'http://gateway',
      broadcast, broadcastAll: jest.fn().mockResolvedValue(undefined), waitForApproval: jest.fn(),
      resumeCheckpoint: {
        version: 1, plan, completedPhases: ['phase-1'],
        completedTasks: [{ phaseId: 'phase-1', taskId: 'task-1' }],
      },
    })

    // Verification failure retries the review instead of spawning futile
    // recovery tasks, and resolves to a resumable review state, not an abort.
    const recoveryCalls = execute.mock.calls.filter((call) => call[1].id.includes('-mission-recovery-'))
    expect(recoveryCalls).toHaveLength(0)
    expect(review.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(result.outputs.status).toBe('awaiting_review')
    // An awaiting-review pause reports the safe-pause guidance (resume to retry
    // only the remaining work), not the reviewer's internal verification text.
    expect(result.outputs.reason).toContain('safe pause')
    expect(completionListener).not.toHaveBeenCalled()
  })
  it('persists and pauses a recovery with an uncertain side effect without another attempt', async () => {
      const plan: Plan = {
        summary: 'Complete work', estimatedDuration: 'short', estimatedCost: 'low',
        requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [],
        phases: [{
          id: 'phase-1', name: 'Execution', goal: 'Work', requiresApproval: false, status: 'completed',
          tasks: [{ id: 'task-1', title: 'Work', description: 'Work', agentRole: 'worker',
            systemPrompt: 'Work', status: 'completed', artifacts: [], output: 'Done' }],
        }],
      }
      jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse())
      jest.spyOn(MissionAgentRuntime.prototype, 'getOrCreateAgent').mockResolvedValue('agent-worker')
      const execute = jest.spyOn(MissionAgentRuntime.prototype, 'executeTask').mockImplementation(async (_agent, task) =>
        task.id === 'task-1'
          ? { output: 'Done', artifacts: [], tokensUsed: 0 }
          : {
            output: 'The outcome of tool "send" is uncertain; reconcile it.',
            incompleteReason: 'The outcome of tool "send" is uncertain; reconcile it.',
            artifacts: [], tokensUsed: 0,
          })
      jest.spyOn(MissionAgentRuntime.prototype, 'stopAllAgents').mockResolvedValue()
      const orchestrator = new MissionOrchestrator()
      jest.spyOn(orchestrator, 'evaluateMissionCompletion').mockResolvedValue({
        satisfied: false, gaps: ['task-1 still needs verification'],
      })
      const result = await orchestrator.run({
        missionId: 'uncertain', prompt: 'Complete work', tenantId: 'tenant-1',
        persistenceUrl: 'http://artifacts', gatewayUrl: 'http://gateway',
        broadcast: jest.fn().mockResolvedValue(undefined), broadcastAll: jest.fn().mockResolvedValue(undefined),
        waitForApproval: jest.fn(),
        resumeCheckpoint: {
          version: 1, plan, completedPhases: ['phase-1'],
          completedTasks: [{ phaseId: 'phase-1', taskId: 'task-1' }],
        },
      })
      expect(execute.mock.calls.filter((call) => call[1].id.includes('-mission-recovery-'))).toHaveLength(1)
      expect(result.outputs.status).toBe('incomplete')
      expect(result.outputs.gaps).toEqual(expect.arrayContaining([expect.stringContaining('uncertain')]))
      expect(result.plan.phases[0].tasks.at(-1)).toMatchObject({ status: 'incomplete', output: expect.stringContaining('uncertain') })
  })
  it('returns a concrete gap when completed phase results do not cover the plan', async () => {
    const plan: Plan = {
      summary: 'Complete the work',
      estimatedDuration: 'short',
      estimatedCost: 'low',
      requiresClarification: false,
      clarificationQuestions: [],
      clarificationAnswers: [],
      phases: [{
        id: 'phase-1',
        name: 'Execution',
        goal: 'Complete the task',
        requiresApproval: false,
        status: 'completed',
        tasks: [{
          id: 'task-1',
          title: 'Complete the task',
          description: 'Complete the task.',
          agentRole: 'worker',
          systemPrompt: 'Complete the task.',
          expectedArtifacts: [],
          status: 'completed',
          artifacts: [],
        }],
      }],
    }

    await expect(new MissionOrchestrator().evaluateMissionCompletion(
      { missionId: 'mission-incomplete', prompt: 'Complete the work' },
      plan,
      { phases: [] },
    )).resolves.toEqual({
      satisfied: false,
      gaps: ['Phase "Execution" (phase-1) has no execution result.'],
    })
  })
});
