import { AgentExecutionPolicy, Phase, Plan, Task, sanitizeAgentMessage } from '@stage7/shared';
import {
  MISSION_TASK_EXECUTION_POLICY,
  TaskExecutionResult,
} from '../../agent/MissionAgentRuntime';
import { applyRuntimeTaskRequirements } from '../../agent/TaskRequirements';
import { missingExpectedArtifacts } from '../../agent/TaskResultParser';
import {
  CompletedTaskSummary,
  MissionPhaseOutput,
  createCompletedTaskSummary,
  recoveryTaskDependencies,
} from '../../types/workflow';
import {
  FAILURE_CODES,
  extractFailureCode,
  isFatalServiceError,
} from '../MissionPersistence';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import { MissionUserInterruptionError, agentIdentityForRole } from '../MissionExecutor';
import type { MissionRecovery } from './MissionRecovery';

export interface ExecuteRecoveryTaskOptions {
  self: MissionRecovery;
  ctx: MissionContext;
  state: MissionRunState;
  plan: Plan;
  gaps: string[];
  recoveryPhase: Phase;
  phaseOutput: MissionPhaseOutput;
  targetTaskIds: string[];
  expectedArtifacts: string[];
  incrementalGuidance: string;
  noProgressGuidance: string;
  recoveryIndex: number;
  pendingArtifactNames: string[];
  artifactAttempts: Map<string, number>;
  lastRecoveryIssue: string;
  completionVerified: boolean;
  completionVerificationFailed: boolean;
}

export type RecoveryTaskOutcome =
  | { kind: 'done'; pendingArtifactNames: string[]; lastRecoveryIssue: string }
  | {
      kind: 'blocked';
      pendingArtifactNames: string[];
      lastRecoveryIssue: string;
      result: {
        verified: boolean;
        gaps: string[];
        reason: string;
        verificationFailed: boolean;
        lastRecoveryIssue: string;
      };
    };

/**
 * Creates, persists, broadcasts, and executes one recovery task for the current
 * gaps, then records its outcome. 'done' means the caller loops to re-evaluate;
 * 'blocked' means the caller returns result unchanged.
 */
export async function executeRecoveryTaskRound(
  options: ExecuteRecoveryTaskOptions,
): Promise<RecoveryTaskOutcome> {
  const {
    self, ctx, state, plan, gaps, recoveryPhase, phaseOutput, targetTaskIds,
    expectedArtifacts, incrementalGuidance, noProgressGuidance, recoveryIndex,
    artifactAttempts, completionVerified, completionVerificationFailed,
  } = options;
  let { pendingArtifactNames, lastRecoveryIssue } = options;
  const agentRuntime = self.agentRuntime;
  const taskIds = recoveryTaskDependencies(
    recoveryPhase.tasks,
    state.completedTaskSummaries.values(),
    targetTaskIds,
  );
  const existingTaskIds = new Set(plan.phases.flatMap((phase) => phase.tasks.map((task) => task.id)));
  let taskNumber = recoveryIndex;
  while (existingTaskIds.has(`${recoveryPhase.id}-mission-recovery-${taskNumber}`)) taskNumber++;
  const taskId = `${recoveryPhase.id}-mission-recovery-${taskNumber}`;
  // The Mission Director decides to create a recovery task with visible
  // rationale: the Mission Evaluator reported unmet requirements.
  await agentRuntime.emitMonologue({
    agentRole: 'mission-director',
    phaseId: recoveryPhase.id,
    thought: `The Mission Evaluator reported ${gaps.length} unmet mission completion requirement(s) in phase "${recoveryPhase.name}": ${gaps.slice(0, 5).join('; ')}. I am creating a recovery task (attempt ${recoveryIndex}) to resolve these gaps before the mission can complete.`,
    text: `Creating mission recovery task (attempt ${recoveryIndex}) for ${gaps.length} gap(s).`,
    data: { recoveryIndex, gaps, targetTaskIds, reason: 'completion_gaps' },
  });
  const recoveryTask: Task = {
    id: taskId,
    title: 'Complete the remaining mission requirements',
    description: `Resolve missing deliverables: ${expectedArtifacts.join(', ') || 'required artifacts'}.`,
    agentRole: 'mission-executor',
    systemPrompt: `Resolve the remaining gaps for tasks: ${targetTaskIds.join(', ') || 'none identified'}. Mission goal: "${ctx.prompt}". Phase: "${recoveryPhase.name}". Produce ${expectedArtifacts.join(', ') || 'the required results'}. Use recorded task state.outputs as context. Perform the work yourself; use tools when needed, but do not substitute a plan or ask the user to produce the deliverable.${incrementalGuidance}${noProgressGuidance}`,
    dependsOnTaskIds: taskIds,
    expectedArtifacts,
    requiredActions: [],
    status: 'pending',
    artifacts: [],
  };
  applyRuntimeTaskRequirements(recoveryTask, ctx.prompt);
  recoveryPhase.tasks.push(recoveryTask);
  recoveryPhase.status = 'in_progress';
  state.completedPhases.delete(recoveryPhase.id);
  phaseOutput.status = 'incomplete';
  self.plan = plan;
  self.setCurrentPlan(plan);
  self.persistence.checkpoint(ctx, state);
  await self.persistence.updatePhase(ctx, recoveryPhase.id, { status: 'in_progress' });
  await self.persistence.persistPlan(ctx, plan);
  await self.broadcast({
    type: 'phase_plan_amended',
    missionId: ctx.missionId,
    timestamp: Date.now(),
    data: {
      phaseId: recoveryPhase.id,
      reviewIndex: recoveryIndex,
      gaps: gaps.map((gap: string) => sanitizeAgentMessage(gap, '').text).filter(Boolean),
      task: recoveryTask,
      plan,
      agentId: agentRuntime.getAgentIdForRole('mission-director'),
      agentName: 'Mission Director',
      agentRole: 'mission-director',
    },
  });

  const startedAt = Date.now();
  await self.persistence.updateTask(ctx, recoveryPhase.id, recoveryTask.id, { status: 'in_progress', startedAt });
  let result: TaskExecutionResult | undefined;
  let failure = '';
  let failureCode: string | undefined;
  let recoveryAttempted = false;
  try {
    const agentId = state.sharedMissionAgentId;
    const args: [
      string,
      Task,
      Phase,
      Plan,
      boolean,
      AgentExecutionPolicy,
      CompletedTaskSummary[],
    ] = [
      agentId,
      recoveryTask,
      recoveryPhase,
      plan,
      false,
      ctx.executionPolicy || MISSION_TASK_EXECUTION_POLICY,
      [...state.completedTaskSummaries.values()],
    ];
    try {
      result = await agentRuntime.executeTask(...args, undefined, undefined, ctx.prompt, ctx.userMessages);
    } catch (error) {
      failureCode = extractFailureCode(error) || undefined;
      if (failureCode === FAILURE_CODES.OUTCOME_UNKNOWN || failureCode === FAILURE_CODES.MODEL_EXHAUSTED
        || failureCode === FAILURE_CODES.CREDENTIAL_REQUIRED) throw error;
      if (isFatalServiceError(error)) throw error;
      const firstError = error instanceof Error ? error.message : String(error);
      // Adapt recovery guidance based on failure classification.
      const retryGuidance = buildRetryGuidance(failureCode, firstError)
      result = await agentRuntime.executeTask(
        ...args,
        retryGuidance,
        undefined,
        ctx.prompt,
        ctx.userMessages,
      );
      recoveryAttempted = true;
    };
  } catch (error) {
    failureCode = extractFailureCode(error) || failureCode;
    if (isFatalServiceError(error) && failureCode !== FAILURE_CODES.OUTCOME_UNKNOWN
      && failureCode !== FAILURE_CODES.CREDENTIAL_REQUIRED) throw error;
    failure = error instanceof Error ? error.message : String(error);
  }

  if (result?.interruption) {
    await handleRecoveryInterruption({ options, result, recoveryTask, recoveryPhase, phaseOutput, plan, state })
  }

  ({ pendingArtifactNames, lastRecoveryIssue } = await recordRecoveryOutcome({
    self, ctx, state, plan, gaps, recoveryPhase, phaseOutput, recoveryTask, targetTaskIds,
    expectedArtifacts, artifactAttempts, result, failure, pendingArtifactNames, lastRecoveryIssue,
  }))

  if (failureCode === FAILURE_CODES.MODEL_EXHAUSTED
    || (result?.incompleteReason && /\bmodel exhausted\b|all models unavailable|model selection exhausted/i.test(result.incompleteReason))) {
    // Loss of the Brain is fatal, not a recoverable mission outcome.
    throw new Error(`Mission recovery aborted because the Brain is unavailable: ${lastRecoveryIssue || result?.incompleteReason || 'model exhausted'}`);
  }
  if (failureCode === FAILURE_CODES.OUTCOME_UNKNOWN
    || failureCode === FAILURE_CODES.CREDENTIAL_REQUIRED
    || (result?.incompleteReason && /\buncertain\b|outcome.?unknown/i.test(result.incompleteReason))) {
    const reviewReason = 'Automatic recovery stopped because a blocker needs attention.';
    const completionGaps = [...gaps, `Recovery task "${recoveryTask.id}" requires review: ${lastRecoveryIssue || 'unresolved blocker'}`];
    await agentRuntime.emitMonologue({
      agentRole: 'mission-director',
      thought: `Recovery cannot safely continue: ${lastRecoveryIssue || 'unresolved blocker'}`,
      text: failureCode === FAILURE_CODES.CREDENTIAL_REQUIRED ? 'Mission needs review: a required secret or authorization is missing.' : 'Mission stopped: recovery is blocked by an unresolved execution issue.',
      data: { decision: failureCode === FAILURE_CODES.CREDENTIAL_REQUIRED ? 'mission_needs_review' : 'mission_incomplete', gaps: completionGaps, failureCode },
    });
    return {
      kind: 'blocked',
      pendingArtifactNames,
      lastRecoveryIssue,
      result: { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue },
    };
  }
  if (recoveryTask.status !== 'completed') {
    const review = await self.evaluateMissionCompletion(ctx, plan, state.outputs);
    await agentRuntime.emitMonologue({
      agentRole: 'mission-director',
      thought: `The mission recovery task "${recoveryTask.id}" did not complete successfully (status: ${recoveryTask.status}). Continuing auto-recovery with another approach rather than awaiting review.`,
      text: `Continuing auto-recovery: recovery task did not complete.`,
      data: { decision: 'mission_autorecover', gaps: review.gaps, reason: 'recovery_failed', recoveryTaskId: recoveryTask.id },
    });
  }
  return { kind: 'done', pendingArtifactNames, lastRecoveryIssue };
}

/** Adapts recovery retry guidance based on the classified failure code. */
function buildRetryGuidance(failureCode: string | undefined, firstError: string): string {
  if (failureCode === FAILURE_CODES.REQUEST_TOO_LARGE) {
    return `The previous attempt failed: ${firstError}. Reduce the task scope and context size; do not repeat the full request. Continue from recorded state.outputs, do not repeat successful or uncertain side effects, and use a smaller, more focused approach.`
  }
  if (failureCode === FAILURE_CODES.TOOL_MISSING) {
    return `The previous attempt failed: ${firstError}. A required tool or capability is missing. Search the live tool catalog, use an authorized alternative, or create a compatible tool. Do not repeat the exact same failing call.`
  }
  if (failureCode === FAILURE_CODES.CREDENTIAL_REQUIRED) {
    return `The previous attempt failed: ${firstError}. A required secret or authorization is missing. Ask the user for the exact named value or permission and wait; never ask the user to choose, install, or configure tools.`
  }
  if (failureCode === FAILURE_CODES.OUTCOME_UNKNOWN) {
    return `The previous attempt failed: ${firstError}. The outcome of a side effect is unknown and must not be repeated. Use recorded receipts to verify what happened, and use another authorized approach if one path is blocked.`
  }
  if (failureCode === FAILURE_CODES.TRANSIENT_SERVICE_ERROR) {
    return `The previous attempt failed: ${firstError}. A transient service error occurred. Retry with a different approach after a brief delay; do not repeat the identical failing call.`
  }
  return `The previous attempt failed: ${firstError}. Continue from recorded state.outputs, do not repeat successful or uncertain side effects, and use another authorized approach.`
}

function buildRecoveryPendingInteraction(args: {
  result: TaskExecutionResult
  recoveryTask: Task
  recoveryPhase: Phase
}) {
  const { result, recoveryTask, recoveryPhase } = args
  const interruption = result.interruption!
  return {
    kind: interruption.kind,
    phaseId: recoveryPhase.id,
    taskId: recoveryTask.id,
    taskTitle: recoveryTask.title,
    agentRole: recoveryTask.agentRole,
    ...(interruption.question ? { question: interruption.question } : {}),
    ...(interruption.credentialRequest ? { credentialRequest: interruption.credentialRequest } : {}),
    ...(interruption.requestId ? { requestId: interruption.requestId } : {}),
    ...(interruption.permission ? { permission: interruption.permission } : {}),
    actionReceipts: result.actionReceipts || [],
    resumeCount: 0,
  }
}

async function persistRecoveryInterruption(args: {
  options: ExecuteRecoveryTaskOptions
  result: TaskExecutionResult
  recoveryTask: Task
  recoveryPhase: Phase
  phaseOutput: MissionPhaseOutput
  plan: Plan
  state: MissionRunState
}): Promise<void> {
  const { options, result, recoveryTask, recoveryPhase, phaseOutput, plan, state } = args
  const { self, ctx } = options
  const interruption = result.interruption!
  state.pendingInteraction = buildRecoveryPendingInteraction({ result, recoveryTask, recoveryPhase })
  recoveryTask.status = 'pending'
  recoveryTask.output = interruption.question || interruption.permission?.explanation || 'Mission is waiting for your response.'
  await self.persistence.updateTask(ctx, recoveryPhase.id, recoveryTask.id, {
    status: 'pending',
    output: recoveryTask.output,
  })
  phaseOutput.tasks.push({
    taskId: recoveryTask.id,
    status: 'pending',
    artifacts: result.artifacts,
    output: recoveryTask.output,
  })
  self.persistence.checkpoint(ctx, state)
  // Persist mission state with state.pendingInteraction BEFORE broadcasting the question,
  // so the frontend can immediately fetch the interaction details.
  const missionStartedAt = recoveryTask.startedAt || Date.now()
  await self.persistence.persistMissionStateOnInterruption(ctx, plan, state.outputs, state.pendingInteraction, missionStartedAt)
}

/** Persists, broadcasts, and throws when a recovery task pauses on user input or permission. */
async function handleRecoveryInterruption(args: {
  options: ExecuteRecoveryTaskOptions
  result: TaskExecutionResult
  recoveryTask: Task
  recoveryPhase: Phase
  phaseOutput: MissionPhaseOutput
  plan: Plan
  state: MissionRunState
}): Promise<never> {
  const { options, result, recoveryTask, recoveryPhase, plan, state } = args
  const { self, ctx } = options
  const interruption = result.interruption!
  await persistRecoveryInterruption(args)
  await self.broadcast({
    type: interruption.kind === 'user_input' ? 'question_asked' : 'permission_required',
    missionId: ctx.missionId,
    timestamp: Date.now(),
    data: {
      phaseId: recoveryPhase.id,
      taskId: recoveryTask.id,
      taskTitle: recoveryTask.title,
      agentRole: recoveryTask.agentRole,
      ...(interruption.question ? { question: interruption.question } : {}),
      ...(interruption.requestId ? { requestId: interruption.requestId } : {}),
      ...(interruption.credentialRequest ? { credentialRequest: interruption.credentialRequest } : {}),
      ...(interruption.permission ? { permission: interruption.permission } : {}),
    },
  })
  throw new MissionUserInterruptionError({
    plan,
    outputs: {
      ...state.outputs,
      status: interruption.kind === 'user_input' ? 'awaiting_user_input' : 'awaiting_permission',
      pendingInteraction: state.pendingInteraction,
    },
    compensations: state.compensations,
  })
}

/** Records the recovery task's terminal outcome, persists it, and broadcasts the event. */
type RecordRecoveryOutcomeArgs = {
  self: MissionRecovery
  ctx: MissionContext
  state: MissionRunState
  plan: Plan
  gaps: string[]
  recoveryPhase: Phase
  phaseOutput: MissionPhaseOutput
  recoveryTask: Task
  targetTaskIds: string[]
  expectedArtifacts: string[]
  artifactAttempts: Map<string, number>
  result: TaskExecutionResult | undefined
  failure: string
  pendingArtifactNames: string[]
  lastRecoveryIssue: string
}

function applyRecoveryOutcome(args: RecordRecoveryOutcomeArgs, completedAt: number): { pendingArtifactNames: string[]; lastRecoveryIssue: string; status: 'completed' | 'incomplete' | 'failed' } {
  const { recoveryTask, expectedArtifacts, artifactAttempts, result, failure } = args
  const status = result ? (result.incompleteReason ? 'incomplete' : 'completed') : 'failed'
  recoveryTask.status = status
  recoveryTask.completedAt = completedAt
  recoveryTask.output = result?.output || failure
  const lastRecoveryIssue = failure || result?.incompleteReason || ''
  recoveryTask.artifacts = result?.artifacts || []
  // Track which artifacts the attempt actually produced so the next round is
  // incremental: resolved artifacts drop out, the rest escalate their method.
  const stillMissing = new Set(missingExpectedArtifacts(recoveryTask.artifacts, expectedArtifacts))
  const pendingArtifactNames = args.pendingArtifactNames.filter((name) => stillMissing.has(name))
  if (stillMissing.size === 0) artifactAttempts.clear()
  return { pendingArtifactNames, lastRecoveryIssue, status }
}

function applyRecoveryPhaseOutcome(args: RecordRecoveryOutcomeArgs): void {
  const { state, gaps, recoveryPhase, phaseOutput, recoveryTask, targetTaskIds } = args
  if (recoveryTask.status === 'completed') {
    recoveryPhase.status = 'completed'
    phaseOutput.status = 'completed'
    state.completedPhases.add(recoveryPhase.id)
    state.completedTasks.set(JSON.stringify([recoveryPhase.id, recoveryTask.id]), {
      phaseId: recoveryPhase.id,
      taskId: recoveryTask.id,
    })
    state.completedTaskSummaries.set(
      recoveryTask.id,
      createCompletedTaskSummary(
        recoveryTask.id,
        recoveryTask.output || '',
        recoveryTask.artifacts,
        recoveryTask.requiredActions,
        recoveryTask.requiresExternalAction,
        undefined,
        { taskIds: targetTaskIds, gaps },
      ),
    )
  } else {
    recoveryPhase.status = 'in_progress'
    phaseOutput.status = 'incomplete'
    state.completedTasks.delete(JSON.stringify([recoveryPhase.id, recoveryTask.id]))
  }
}

async function broadcastRecoveryOutcome(args: RecordRecoveryOutcomeArgs, completedAt: number): Promise<void> {
  const { self, ctx, recoveryPhase, recoveryTask, result, failure } = args
  await self.broadcast({
    type: recoveryTask.status === 'completed' ? 'task_completed' : recoveryTask.status === 'incomplete' ? 'task_incomplete' : 'task_failed',
    missionId: ctx.missionId,
    timestamp: completedAt,
    data: {
      phaseId: recoveryPhase.id,
      taskId: recoveryTask.id,
      taskTitle: recoveryTask.title,
      ...agentIdentityForRole(self.agentRuntime, recoveryTask.agentRole),
      ...(result
        ? {
          artifacts: result.artifacts,
          output: sanitizeAgentMessage(result.output, '').text.slice(0, 4_000),
          tokensUsed: result.tokensUsed,
          ...(result.incompleteReason
            ? { error: sanitizeAgentMessage(result.incompleteReason, 'The Agent did not produce a readable result.').text }
            : {}),
        }
        : { error: sanitizeAgentMessage(failure, 'The Agent did not produce a readable result.').text }),
    },
  })
}

async function recordRecoveryOutcome(args: RecordRecoveryOutcomeArgs): Promise<{ pendingArtifactNames: string[]; lastRecoveryIssue: string }> {
  const { self, ctx, state, recoveryPhase, phaseOutput, recoveryTask } = args
  const completedAt = Date.now()
  const outcome = applyRecoveryOutcome(args, completedAt)
  await self.persistence.updateTask(ctx, recoveryPhase.id, recoveryTask.id, {
    status: recoveryTask.status,
    completedAt,
    output: recoveryTask.output,
    artifacts: recoveryTask.artifacts,
  })
  phaseOutput.tasks.push({
    taskId: recoveryTask.id,
    status: outcome.status,
    artifacts: recoveryTask.artifacts,
    output: recoveryTask.output,
  })
  applyRecoveryPhaseOutcome(args)
  self.persistence.checkpoint(ctx, state)
  await self.persistence.updatePhase(ctx, recoveryPhase.id, { status: 'completed' })
  await broadcastRecoveryOutcome(args, completedAt)
  await self.controlCheckpoint?.()
  return outcome
}
