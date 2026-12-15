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

describe('MissionOrchestrator checkpoint recovery (part 3)', () => {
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
  it('retries a transient phase-review failure before completing the phase', async () => {
    const plan: Plan = {
      summary: 'Complete and verify the requested work',
      estimatedDuration: 'short',
      estimatedCost: 'low',
      requiresClarification: false,
      clarificationQuestions: [],
      clarificationAnswers: [],
      phases: [{
        id: 'phase-1',
        name: 'Execution',
        goal: 'Complete and verify the requested work',
        requiresApproval: false,
        status: 'pending',
        tasks: [],
      }],
    }
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse())
    // An empty resume plan is not reusable, so the planner regenerates it with
    // the phase under test; reviewPhase then fails transiently once before the
    // phase completes.
    jest.spyOn(MissionAgentRuntime.prototype, 'executePromptTask').mockResolvedValue({
      output: JSON.stringify({
        ...plan,
        phases: [{
          ...plan.phases[0]!,
          tasks: [{
            id: 'phase-1-task-1',
            title: 'Complete and verify the requested work',
            description: 'Complete and verify the requested work.',
            agentRole: 'assistant',
            systemPrompt: 'Complete and verify the requested work.',
            dependsOnTaskIds: [],
            expectedArtifacts: [],
            requiredActions: [],
            status: 'pending' as const,
            artifacts: [],
          }],
        }],
      }),
      requestId: 'planner-request',
      artifacts: [],
      tokensUsed: 1,
    })
    jest.spyOn(MissionAgentRuntime.prototype, 'getOrCreateAgent').mockResolvedValue('agent-assistant')
    jest.spyOn(MissionAgentRuntime.prototype, 'executeTask').mockResolvedValue({
      output: 'The work is complete.',
      artifacts: [],
      tokensUsed: 1,
    })
    const reviewPhase = jest.spyOn(MissionAgentRuntime.prototype, 'reviewPhase')
      .mockRejectedValueOnce(new Error('review service unavailable'))
      .mockResolvedValue({ satisfied: true, gaps: [] })
    const reviewMissionCompletion = jest.spyOn(MissionAgentRuntime.prototype, 'reviewMissionCompletion')
      .mockResolvedValue({ satisfied: true, gaps: [] })
    const broadcast = jest.fn().mockResolvedValue(undefined)

    const result = await new MissionOrchestrator().run({
      missionId: 'mission-phase-review-failure',
      prompt: 'Complete and verify the requested work',
      tenantId: 'tenant-1',
      persistenceUrl: 'http://artifacts',
      gatewayUrl: 'http://gateway',
      broadcast,
      broadcastAll: jest.fn().mockResolvedValue(undefined),
      waitForApproval: jest.fn(),
      resumePlan: plan,
    })

    expect(result.outputs.status).toBe('completed')
    expect(result.plan.phases[0]?.status).toBe('completed')
    expect(reviewPhase).toHaveBeenCalledTimes(2)
    expect(reviewMissionCompletion).toHaveBeenCalled()
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'phase_completed' }))
    expect(broadcast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'mission_incomplete' }))
  })
  it('retries a failed task once from its safe checkpoint before recording it as failed', async () => {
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
        goal: 'Complete the work',
        requiresApproval: false,
        status: 'pending',
        tasks: [{
          id: 'task-1',
          title: 'Complete the work',
          description: 'Complete the work.',
          agentRole: 'worker',
          systemPrompt: 'Be thorough.',
          expectedArtifacts: [],
          status: 'pending',
          artifacts: [],
        }],
      }],
    }
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse())
    jest.spyOn(MissionAgentRuntime.prototype, 'getOrCreateAgent').mockResolvedValue('agent-worker')
    const executeTask = jest.spyOn(MissionAgentRuntime.prototype, 'executeTask')
      .mockRejectedValueOnce(new Error('Brain request failed (503)'))
      .mockResolvedValueOnce({ output: 'The work is complete.', artifacts: [], tokensUsed: 1 })
    jest.spyOn(MissionAgentRuntime.prototype, 'reviewPhase')
      .mockResolvedValue({ satisfied: true, gaps: [] })
    jest.spyOn(MissionAgentRuntime.prototype, 'reviewMissionCompletion')
      .mockResolvedValue({ satisfied: true, gaps: [] })

    const result = await new MissionOrchestrator().run({
      missionId: 'mission-safe-task-retry',
      prompt: 'Complete the work',
      tenantId: 'tenant-1',
      persistenceUrl: 'http://artifacts',
      gatewayUrl: 'http://gateway',
      broadcast: jest.fn().mockResolvedValue(undefined),
      broadcastAll: jest.fn().mockResolvedValue(undefined),
      waitForApproval: jest.fn(),
      resumePlan: plan,
    })

    expect(result.outputs.status).toBe('completed')
    expect(executeTask).toHaveBeenCalledTimes(2)
    expect(executeTask.mock.calls[1]?.[7]).toContain('work saved so far')
  })
  it('pauses on an Agent input request and resumes the task after the user responds', async () => {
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
        goal: 'Complete the work',
        requiresApproval: false,
        status: 'pending',
        tasks: [{
          id: 'task-1',
          title: 'Complete the work',
          description: 'Complete the requested action.',
          agentRole: 'worker',
          systemPrompt: 'Use the required values.',
          expectedArtifacts: [],
          status: 'pending',
          artifacts: [],
        }],
      }],
    }
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse())
    jest.spyOn(MissionAgentRuntime.prototype, 'getOrCreateAgent').mockResolvedValue('agent-worker')
    const executeTask = jest.spyOn(MissionAgentRuntime.prototype, 'executeTask')
      .mockResolvedValueOnce({
        output: '__ASK_USER__:{"question":"Which account should be used?"}',
        artifacts: [],
        actionReceipts: [
          { toolId: 'lookup-account', isError: false, content: '{"found":false}', outcome: 'success' },
          { toolId: 'protected-api', isError: true, content: 'credentials required', outcome: 'question_asked', actionKey: 'a'.repeat(64) },
        ],
        interruption: {
          kind: 'user_input', question: 'Which account should be used?',
          credentialRequest: {
            executionId: 'exec-1', toolId: 'protected-api', toolName: 'Protected API',
            missingCredentials: [{ key: 'account', label: 'Account' }],
          },
        },
        tokensUsed: 2,
      })
      .mockResolvedValueOnce({
        output: 'The requested action is complete.',
        artifacts: [],
        actionReceipts: [{ toolId: 'send-message', isError: false, content: '{"sent":true}', outcome: 'success' }],
        tokensUsed: 5,
      })
    jest.spyOn(MissionAgentRuntime.prototype, 'reviewPhase')
      .mockResolvedValue({ satisfied: true, gaps: [] })
    jest.spyOn(MissionAgentRuntime.prototype, 'reviewMissionCompletion')
      .mockResolvedValue({ satisfied: true, gaps: [] })
    const checkpoints: MissionActivityCheckpoint[] = []
    const broadcast = jest.fn().mockResolvedValue(undefined)
    const context = {
      missionId: 'mission-ask-user',
      prompt: 'Complete the action',
      tenantId: 'tenant-1',
      persistenceUrl: 'http://artifacts',
      gatewayUrl: 'http://gateway',
      broadcast,
      broadcastAll: jest.fn().mockResolvedValue(undefined),
      waitForApproval: jest.fn(),
      resumePlan: plan,
      onCheckpoint: (checkpoint: MissionActivityCheckpoint) => checkpoints.push(checkpoint),
    }
    const first = await new MissionOrchestrator().run(context)

    expect(first.outputs.status).toBe('awaiting_user_input')
    expect(first.outputs.pendingInteraction).toMatchObject({
      kind: 'user_input',
      taskId: 'task-1',
      question: 'Which account should be used?',
    })
    expect(first.plan.phases[0]?.tasks[0]?.status).toBe('pending')
    expect(executeTask).toHaveBeenCalledTimes(1)
    expect(first.plan.phases[0]?.tasks[0]?.output).toContain('Which account should be used?')
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'question_asked',
      data: expect.objectContaining({ taskId: 'task-1', question: 'Which account should be used?' }),
    }))
    const checkpoint = checkpoints.at(-1)!
    expect(checkpoint.pendingInteraction).toEqual(first.outputs.pendingInteraction)
    const evaluatePlanLoad = jest.spyOn(MissionAgentRuntime.prototype, 'evaluatePlanLoad')

    const resumed = await new MissionOrchestrator().run({
      ...context,
      resumePlan: first.plan,
      resumeCheckpoint: checkpoints.at(-1)!,
      interactionResponse: 'The commercial account.',
      userMessages: ['Use secret:account_key.', 'The commercial account.'],
    })
    expect(resumed.outputs.status).toBe('completed')
    expect(executeTask).toHaveBeenCalledTimes(2)
    expect(executeTask.mock.calls[1]?.[8]).toMatchObject({
      response: 'The commercial account.',
      pendingInteraction: expect.objectContaining({
        taskId: 'task-1',
        actionReceipts: [{ toolId: 'lookup-account', isError: false, content: '{"found":false}', outcome: 'success' }],
      }),
    })
    expect(executeTask.mock.calls[1]?.[10]).toEqual(['Use secret:account_key.', 'The commercial account.'])
    // A resume with an interaction response asks the Planner to evaluate the
    // existing plan (keeping it vs. regenerating) instead of silently reusing it.
    expect(evaluatePlanLoad).toHaveBeenCalledWith(expect.objectContaining({
      missionId: 'mission-ask-user',
      isResume: true,
    }))
  })
  it('completes the mission when recovery evidence satisfies the original unmet requirement (successful recovery)', async () => {
    jest.spyOn(MissionAgentRuntime.prototype, 'reviewMissionCompletion').mockResolvedValue({ satisfied: true, gaps: [] })
    const plan: Plan = {
      summary: 'Send an SMS',
      estimatedDuration: 'short',
      estimatedCost: 'low',
      requiresClarification: false,
      clarificationQuestions: [],
      clarificationAnswers: [],
      phases: [{
        id: 'phase-1',
        name: 'Send',
        goal: 'Send an SMS',
        requiresApproval: false,
        status: 'in_progress',
        tasks: [{
          id: 'task-1',
          title: 'Send the SMS',
          description: 'Send an SMS to +15551234567',
          agentRole: 'assistant',
          systemPrompt: 'Send the SMS.',
          dependsOnTaskIds: [],
          expectedArtifacts: [],
          requiredActions: [{ toolId: '__external_action__', outcome: 'success' }],
          requiresExternalAction: true,
          status: 'incomplete',
          artifacts: [],
          output: 'No verified send.',
        }, {
          id: 'phase-1-mission-recovery-1',
          title: 'Recovery send',
          description: 'Recovery send evidence',
          agentRole: 'assistant',
          systemPrompt: 'Produce recovery evidence.',
          dependsOnTaskIds: ['task-1'],
          expectedArtifacts: [],
          requiredActions: [],
          requiresExternalAction: false,
          status: 'completed',
          artifacts: [],
        }],
      }],
    }
    const result = await new MissionOrchestrator().evaluateMissionCompletion(
      { missionId: 'mission-recovery', prompt: 'Send an SMS', tenantId: 'tenant-1', metadata: {}, agentRuntimeUrl: 'http://agent-runtime' },
      plan,
      {
        phases: [{
          phaseId: 'phase-1',
          status: 'in_progress',
          tasks: [
            { taskId: 'task-1', status: 'incomplete', artifacts: [], output: 'No verified send.' },
            {
              taskId: 'phase-1-mission-recovery-1',
              status: 'completed',
              artifacts: [{
                name: 'system-action-receipts.json',
                type: 'json',
                content: JSON.stringify([{
                  toolId: 'text-service-twilio-sms',
                  outcome: 'success',
                  binding: { operation: 'send_sms', recipients: ['+15551234567'], message: 'Hello', executionId: 'sms-exec-1' },
                }]),
              }],
            },
          ],
        }],
      },
    )
    expect(result.satisfied).toBe(true)
    expect(result.gaps).toEqual([])
  })
});
