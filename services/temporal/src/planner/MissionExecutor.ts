import {
  AgentExecutionPolicy,
  Plan,
  Phase,
  Task,
  sanitizeAgentMessage,
} from '@stage7/shared';
import { logger } from '@stage7/shared';
import {
  MissionAgentRuntime,
  MISSION_TASK_EXECUTION_POLICY,
  TaskExecutionResult,
  resolveAgentIdentity,
} from '../agent/MissionAgentRuntime';
import { dependencyArtifactGaps, missingDependencyInputs } from '../agent/TaskResultParser';
import {
  CompletedTaskSummary,
  createCompletedTaskSummary,
  MissionTaskCheckpoint,
  MAX_DEPENDENCY_INPUT_RERUNS,
  isRecoveryTask,
} from '../types/workflow';
import type { MissionPhaseOutput } from '../types/workflow';
import { MissionStageCompletedListener } from '../listeners/MissionStageCompletedListener';
import { MissionPersistence, isFatalServiceError } from './MissionPersistence';
import type { MissionRunState } from './MissionPersistence';
import type { MissionContext } from './MissionOrchestrator';

export class MissionUserInterruptionError extends Error {
  constructor(readonly result: { plan: Plan; outputs: any; compensations: Array<{ phaseId: string; action: string }> }) {
    super('Mission is waiting for a user response');
    this.name = 'MissionUserInterruptionError';
  }
}

/**
 * Derive the broadcast agent identity for a task's planned role, consistent
 * with resolveAgentIdentity / getAgentIdForRole in MissionAgentRuntime and
 * with executeMissionTaskActivity attribution.
 */
export function agentIdentityForRole(agentRuntime: MissionAgentRuntime, role: string): { agentId: string; agentName: string; agentRole: string } {
  const identity = resolveAgentIdentity(role);
  return {
    agentId: agentRuntime.getAgentIdForRole(role),
    agentName: identity.agentName,
    agentRole: identity.agentRole,
  };
}

export function missionPromptWithMessages(ctx: Pick<MissionContext, 'prompt' | 'userMessages'>): string {
  const messages = ctx.userMessages || [];
  return messages.length
    ? `${ctx.prompt}\n\nSubsequent user messages (in order):\n${JSON.stringify(messages)}`
    : ctx.prompt;
}

/** First recorded output in a phase that reports an uncertain action outcome, if any. */
export function findUncertainAction(phaseOutput: { tasks: Array<{ status: string; output?: string }> }): string {
  return phaseOutput.tasks
    .filter((task) => task.status !== 'completed')
    .map((task) => task.output || '')
    .find((output) => /\buncertain\b|outcome.?unknown/i.test(output)) || '';
}

/** Dependencies for {@link MissionExecutor}: the agent runtime, persistence,
 * and the per-run MissionContext callbacks/state. `broadcast`,
 * `controlCheckpoint`, `heartbeat`, and `executionPolicy` fall back to the
 * corresponding MissionContext values when not supplied here.
 * `recoverPhase` is the phase-review recovery loop owned by
 * MissionOrchestrator (it remains there); `executePhase` delegates to it.
 * `onCompletedTaskSummariesChanged` lets the orchestrator mirror the run's
 * completed-task summaries for handleUserMessage. */
export interface MissionExecutorDeps {
  agentRuntime: MissionAgentRuntime;
  persistence: MissionPersistence;
  ctx: MissionContext;
  broadcast?: MissionContext['broadcast'];
  controlCheckpoint?: MissionContext['controlCheckpoint'];
  heartbeat?: MissionContext['heartbeat'];
  executionPolicy?: AgentExecutionPolicy;
  recoverPhase?: (
    ctx: MissionContext,
    state: MissionRunState,
    phaseRun: { phase: Phase },
    phaseOutput: any,
    completedInPhase: Set<string>,
    taskRerunGuidance: Map<string, string>,
  ) => Promise<boolean>;
  onCompletedTaskSummariesChanged?: (summaries: CompletedTaskSummary[]) => void;
}

export class MissionExecutor {
  readonly agentRuntime: MissionAgentRuntime;
  readonly persistence: MissionPersistence;
  readonly ctx: MissionContext;
  readonly broadcast: MissionContext['broadcast'];
  readonly controlCheckpoint: MissionContext['controlCheckpoint'];
  readonly heartbeat: MissionContext['heartbeat'];
  readonly executionPolicy: AgentExecutionPolicy | undefined;
  private readonly recoverPhaseFn: MissionExecutorDeps['recoverPhase'];
  private readonly onCompletedTaskSummariesChanged: MissionExecutorDeps['onCompletedTaskSummariesChanged'];

  constructor(deps: MissionExecutorDeps) {
    this.agentRuntime = deps.agentRuntime;
    this.persistence = deps.persistence;
    this.ctx = deps.ctx;
    this.broadcast = deps.broadcast ?? deps.ctx.broadcast;
    this.controlCheckpoint = deps.controlCheckpoint ?? deps.ctx.controlCheckpoint;
    this.heartbeat = deps.heartbeat ?? deps.ctx.heartbeat;
    this.executionPolicy = deps.executionPolicy ?? deps.ctx.executionPolicy;
    this.recoverPhaseFn = deps.recoverPhase;
    this.onCompletedTaskSummariesChanged = deps.onCompletedTaskSummariesChanged;
  }

  private syncCompletedTaskSummaries(state: MissionRunState): void {
    this.onCompletedTaskSummariesChanged?.([...state.completedTaskSummaries.values()]);
  }

  /**
   * Executes one phase of the adopted plan (the body of the former phase
   * loop): replays checkpointed tasks, runs pending tasks, applies
   * phase-review recovery rounds, and resolves phase approval. Returns the
   * state-machine transition for the driver loop.
   */
  async executePhase(
    ctx: MissionContext,
    state: MissionRunState,
    phaseIndex: number,
  ): Promise<{ kind: 'completed' } | { kind: 'incomplete' } | { kind: 'rejected'; phaseId: string; reason?: string }> {
    const agentRuntime = this.agentRuntime!;
    let phase = state.plan!.phases[phaseIndex]!;
    let phaseIsComplete = state.completedPhases.has(phase.id);
    if (phaseIsComplete && phase.tasks.some((task) =>
      !state.completedTasks.has(JSON.stringify([phase.id, task.id])),
    )) {
      logger.warn(
        { missionId: ctx.missionId, phaseId: phase.id },
        'Checkpoint marked a phase complete without all task results; resuming the missing work',
      );
      phaseIsComplete = false;
      state.completedPhases.delete(phase.id);
    }
    if (!phaseIsComplete) {
      await this.broadcast({ type: 'phase_started', missionId: ctx.missionId, timestamp: Date.now(), data: { phaseId: phase.id, phaseName: phase.name } });
      await this.persistence.updatePhase(ctx, phase.id, { status: 'in_progress' });
      phase.status = 'in_progress';
    }
    const phaseOutput: any = {
      phaseId: phase.id,
      name: phase.name,
      status: 'completed',
      tasks: phaseIsComplete
        ? phase.tasks.map((task) => ({
          taskId: task.id,
          status: task.status,
          artifacts: task.artifacts || [],
          output: task.output || '',
        }))
        : [],
    };
    const completedInPhase = new Set<string>();
    // Guidance injected when a completed dependency is reopened for a bounded rerun
    // because it did not produce a declared artifact (a missing input).
    const taskRerunGuidance = new Map<string, string>();
    for (const task of phase.tasks) {
      const savedTask = state.completedTasks.get(JSON.stringify([phase.id, task.id]));
      if (savedTask) await this.executeTaskActivity(ctx, state, phase, phaseOutput, completedInPhase, taskRerunGuidance, task, savedTask);
    }

    await this.runPendingTasks(ctx, state, phase, phaseOutput, completedInPhase, taskRerunGuidance);
    await this.controlCheckpoint?.();
    state.uncertainActionIssue = findUncertainAction(phaseOutput);
    if (state.uncertainActionIssue) {
      phaseOutput.status = 'incomplete';
      state.outputs.phases.push(phaseOutput);
      return { kind: 'incomplete' };
    }
      const phaseRun = { phase };
      let phaseReviewSatisfied = phaseIsComplete;
      if (!phaseIsComplete) {
        phaseReviewSatisfied = await this.recoverPhaseFn!(ctx, state, phaseRun, phaseOutput, completedInPhase, taskRerunGuidance);
      }
      phase = phaseRun.phase;
    if (!phaseReviewSatisfied) {
      logger.error({ missionId: ctx.missionId, phaseId: phase.id }, 'Mission phase was not completed because its review did not confirm the phase goal');
      phaseOutput.status = 'incomplete';
      await this.persistence.updatePhase(ctx, phase.id, { status: 'in_progress' });
      phase.status = 'in_progress';
      state.outputs.phases.push(phaseOutput);
      return { kind: 'incomplete' };
    }
    if (!phaseIsComplete) {
      await agentRuntime.emitMonologue({
        agentRole: 'mission-director',
        phaseId: phase.id,
        thought: `Phase "${phase.name}" review is satisfied: its tasks are completed and the phase reviewer confirmed the phase goal. The phase is complete. I am marking it awaiting_approval so the completion is persisted before the mission continues to the next phase.`,
        text: `Phase "${phase.name}" is complete; moving to awaiting_approval.`,
        data: { phaseId: phase.id, phaseName: phase.name, decision: 'phase_complete_awaiting_approval' },
      });
      await this.persistence.updatePhase(ctx, phase.id, { status: 'awaiting_approval' });
      phase.status = 'awaiting_approval';
      await this.broadcast({ type: 'phase_completed', missionId: ctx.missionId, timestamp: Date.now(), data: { phaseId: phase.id, phaseName: phase.name, artifacts: phaseOutput.tasks.flatMap((t: any) => t.artifacts) } });
    }

    if (phaseIsComplete) {
      state.outputs.phases.push(phaseOutput);
      await new MissionStageCompletedListener().onStageCompleted(
        state.workflowInput,
          state.plan!,
        phaseOutput as MissionPhaseOutput,
      );
      return { kind: 'completed' };
    }
    if (phase.requiresApproval) {
      const question = phase.approvalQuestion || `Phase "${phase.name}" complete. Approve to continue?`;
      const approvalId = `approval-${ctx.missionId}-${phase.id}-${Date.now()}`;
      await agentRuntime.emitMonologue({
        agentRole: 'mission-director',
        phaseId: phase.id,
        thought: `Phase "${phase.name}" is complete and its plan requires explicit approval before the mission continues. I am requesting approval with question: "${question}". The mission will pause here until the user approves or rejects.`,
        text: `Requesting approval for phase "${phase.name}".`,
        data: { phaseId: phase.id, phaseName: phase.name, decision: 'approval_requested' },
      });
      await this.persistence.updatePhase(ctx, phase.id, { approvalQuestion: question });
      phase.approvalQuestion = question;
      await this.broadcast({
        type: 'approval_requested',
        missionId: ctx.missionId,
        timestamp: Date.now(),
        data: { approvalId, phaseId: phase.id, phaseName: phase.name, question },
      });
      const decision = await ctx.waitForApproval(phase.id, question);
      if (!decision.approved) {
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          phaseId: phase.id,
          thought: `The user rejected phase "${phase.name}": ${decision.reason}. I am halting the mission at this phase with status rejected_at_phase; no further phases will execute.`,
          text: `Phase "${phase.name}" rejected by user; mission halted.`,
          data: { phaseId: phase.id, reason: decision.reason, decision: 'approval_rejected' },
        });
        await this.persistence.updatePhase(ctx, phase.id, { status: 'rejected', rejectionReason: decision.reason });
        phase.status = 'rejected';
        phase.rejectionReason = decision.reason;
        await this.broadcast({ type: 'approval_rejected', missionId: ctx.missionId, timestamp: Date.now(), data: { phaseId: phase.id, reason: decision.reason } });
        return { kind: 'rejected', phaseId: phase.id, reason: decision.reason };
      }
      await agentRuntime.emitMonologue({
        agentRole: 'mission-director',
        phaseId: phase.id,
        thought: `The user approved phase "${phase.name}". I am marking the phase approved and the mission will continue to the next phase.`,
        text: `Phase "${phase.name}" approved by user.`,
        data: { phaseId: phase.id, decision: 'approval_approved' },
      });
      await this.persistence.updatePhase(ctx, phase.id, { status: 'approved', approvedAt: Date.now(), approvedBy: 'user' });
      phase.status = 'approved';
      phase.approvedBy = 'user';
      await this.broadcast({ type: 'approval_approved', missionId: ctx.missionId, timestamp: Date.now(), data: { phaseId: phase.id } });
    } else {
      await agentRuntime.emitMonologue({
        agentRole: 'mission-director',
        phaseId: phase.id,
        thought: `Phase "${phase.name}" is complete and does not require separate approval. I am marking it completed and the mission will continue to the next phase.`,
        text: `Phase "${phase.name}" marked completed (no approval required).`,
        data: { phaseId: phase.id, decision: 'phase_auto_completed' },
      });
      await this.persistence.updatePhase(ctx, phase.id, { status: 'completed' });
      phase.status = 'completed';
    }
    state.completedPhases.add(phase.id);
    this.persistence.checkpoint(ctx, state);
    state.outputs.phases.push(phaseOutput);
    if (phaseOutput.status === 'completed') {
      await new MissionStageCompletedListener().onStageCompleted(
        state.workflowInput,
          state.plan!,
        phaseOutput as MissionPhaseOutput,
      );
    }
    return { kind: 'completed' };
  }
  /**
   * Executes a single mission task (the former executeTask closure): runs the
   * agent, handles interruption/continuation and failure bookkeeping, and
   * records results into the phase output and checkpoint state. Throws
   * MissionUserInterruptionError when the task pauses for the user.
   */
  async executeTaskActivity(
    ctx: MissionContext,
    state: MissionRunState,
    phase: Phase,
    phaseOutput: any,
    completedInPhase: Set<string>,
    taskRerunGuidance: Map<string, string>,
    task: Task,
    savedTask: MissionTaskCheckpoint | undefined,
  ): Promise<void> {
    const agentRuntime = this.agentRuntime!;
    const plan = state.plan!;
    this.heartbeat?.();
    const taskKey = JSON.stringify([phase.id, task.id]);
    if (!savedTask) {
      const startedAt = Date.now();
      await this.broadcast({
        type: 'task_started',
        missionId: ctx.missionId,
        timestamp: Date.now(),
        data: {
          phaseId: phase.id,
          taskId: task.id,
          taskTitle: task.title,
          ...agentIdentityForRole(agentRuntime, task.agentRole),
        },
      });
      await this.persistence.updateTask(ctx, phase.id, task.id, { status: 'in_progress', startedAt });
      task.status = 'in_progress';
      task.startedAt = startedAt;
    }

    let result: TaskExecutionResult;
    const previousInteraction = ctx.resumeCheckpoint?.pendingInteraction;
    const continuationInteraction = previousInteraction
      ? {
          ...previousInteraction,
          actionReceipts: previousInteraction.actionReceipts?.filter((receipt) =>
            !(receipt.toolId === '__create_tool' && receipt.outcome === 'permission_required')
            && !(previousInteraction.credentialRequest
              && receipt.toolId === previousInteraction.credentialRequest.toolId
              && receipt.outcome === 'question_asked'),
          ),
        }
      : undefined;
    const continuation = previousInteraction
      && continuationInteraction
      && previousInteraction.phaseId === phase.id
      && previousInteraction.taskId === task.id
      && ctx.interactionResponse
      ? { response: ctx.interactionResponse, pendingInteraction: continuationInteraction }
      : undefined;
    try {
      const agentId = state.sharedMissionAgentId;
      const executionArgs: [
        string,
        Task,
        Phase,
        Plan,
        boolean,
        AgentExecutionPolicy,
        CompletedTaskSummary[],
      ] = [
        agentId,
        task,
        phase,
        plan,
        !!savedTask,
        this.executionPolicy || MISSION_TASK_EXECUTION_POLICY,
        [...state.completedTaskSummaries.values()],
      ];
      const taskRetryGuidance = taskRerunGuidance.get(task.id)
        ?? (savedTask ? ctx.retryGuidance : undefined);
      try {
        result = taskRetryGuidance
          ? await agentRuntime.executeTask(...executionArgs, taskRetryGuidance, continuation, ctx.prompt, ctx.userMessages)
          : continuation
            ? await agentRuntime.executeTask(...executionArgs, undefined, continuation, ctx.prompt, ctx.userMessages)
            : await agentRuntime.executeTask(...executionArgs, undefined, undefined, ctx.prompt, ctx.userMessages);
      } catch (err) {
        if (savedTask) throw err;
        const firstError = err instanceof Error ? err.message : String(err);
        if (/saved progress for this task became too large to store/i.test(firstError)) throw err;
        logger.warn(
          { missionId: ctx.missionId, phaseId: phase.id, taskId: task.id, error: firstError },
          'Retrying failed mission task from its persisted safe checkpoint',
        );
        const retryGuidance = [
          `The previous attempt failed: ${firstError}`,
          'Continue from the work saved so far.',

          'Do not repeat external actions whose outcome is already recorded or uncertain.',
        ].join(' ');
        result = continuation
          ? await agentRuntime.executeTask(...executionArgs, retryGuidance, continuation, ctx.prompt, ctx.userMessages)
          : await agentRuntime.executeTask(...executionArgs, retryGuidance, undefined, ctx.prompt, ctx.userMessages);
      }

      // Agent owns the task outcome: if the agent could not accomplish the
      // task within its execution budget, give it one bounded recovery turn
      // framed as its responsibility to retry differently, ask for help, or
      // delegate — instead of the overseer marking the task failed and moving on.
      if (result.incompleteReason && !savedTask
        && !/\buncertain\b|outcome.?unknown/i.test(result.incompleteReason)) {
        const agentRecoveryGuidance = [
          `You did not accomplish this task: ${result.incompleteReason}`,
          'Retry the task with a different approach, ask for help, or delegate to another agent.',
          'Do not repeat actions whose outcome is already recorded or uncertain.',
        ].join(' ');
        try {
          result = await agentRuntime.executeTask(...executionArgs, agentRecoveryGuidance, undefined, ctx.prompt, ctx.userMessages);
        } catch (recoveryErr) {
          if (recoveryErr instanceof MissionUserInterruptionError) throw recoveryErr;
          if (isFatalServiceError(recoveryErr)) throw recoveryErr;
          // The recovery turn did not produce a completion; record the outcome below.
        }
      }

    } catch (err) {
      if (err instanceof MissionUserInterruptionError) throw err;
      if (isFatalServiceError(err)) throw err;
      if (!savedTask) {
        const error = err instanceof Error ? err.message : String(err);
        const completedAt = Date.now();
        try {
          await this.persistence.updateTask(ctx, phase.id, task.id, { status: 'failed', completedAt, output: error });
        } catch (e) {
          if (isFatalServiceError(e)) throw e;
        }
        task.status = 'failed';
        task.completedAt = completedAt;
        task.output = error;
        await this.broadcast({
          type: 'task_failed',
          missionId: ctx.missionId,
          timestamp: Date.now(),
          data: {
            phaseId: phase.id,
            taskId: task.id,
            taskTitle: task.title,
            ...agentIdentityForRole(agentRuntime, task.agentRole),
            error,
          },
        });
      }
      // For non-saved tasks or general failures, don't abort mission - mark failed and continue
      if (!savedTask) {
        const taskKey = JSON.stringify([phase.id, task.id]);
        const error = err instanceof Error ? err.message : String(err);
        if (!state.completedTasks.has(taskKey)) {
          state.completedTasks.set(taskKey, { phaseId: phase.id, taskId: task.id });
          this.persistence.checkpoint(ctx, state);
        }
        phaseOutput.tasks.push({ taskId: task.id, status: 'failed' as any, artifacts: task.artifacts || [] });
        state.compensations.push({ phaseId: phase.id, action: `revert-phase-${phase.id}` });
        completedInPhase.add(task.id);
        state.completedTaskSummaries.set(
          task.id,
          createCompletedTaskSummary(task.id, task.output || error, task.artifacts || [], task.requiredActions, task.requiresExternalAction),
        );
        this.syncCompletedTaskSummaries(state);
        return;
      }
      throw err;
    }

    if (result.interruption) {
      const interruption = result.interruption;
      state.pendingInteraction = {
        kind: interruption.kind,
        phaseId: phase.id,
        taskId: task.id,
        taskTitle: task.title,
        agentRole: task.agentRole,
        ...(interruption.question ? { question: interruption.question } : {}),
        ...(interruption.credentialRequest ? { credentialRequest: interruption.credentialRequest } : {}),
        ...(interruption.requestId ? { requestId: interruption.requestId } : {}),
        ...(interruption.permission ? { permission: interruption.permission } : {}),
        actionReceipts: result.actionReceipts || [],
        // Each resume must get a strictly increasing count. Using a truthy
        // check here treated an initial count of 0 as "unset" and reset it
        // to 0, so every resume reused the same `...:resume-1` task id. Once
        // that id completed with a question, the cached "completed" receipt was
        // replayed on later resumes and the Brain was never consulted again.
        resumeCount: continuation
          ? (continuation.pendingInteraction.resumeCount || 0) + 1
          : 0,
      };
      task.status = 'pending';
      task.output = interruption.question || interruption.permission?.explanation || 'Mission is waiting for your response.';
      await this.persistence.updateTask(ctx, phase.id, task.id, {
        status: 'pending',
        output: task.output,
      });
      this.persistence.checkpoint(ctx, state);
      // Persist mission state with state.pendingInteraction BEFORE broadcasting the question,
      // so the frontend can immediately fetch the interaction details.
      const missionStartedAt = task.startedAt || Date.now();
      await this.persistence.persistMissionStateOnInterruption(ctx, plan, state.outputs, state.pendingInteraction, missionStartedAt);
      await this.broadcast({
        type: interruption.kind === 'user_input' ? 'question_asked' : 'permission_required',
        missionId: ctx.missionId,
        timestamp: Date.now(),
        data: {
          phaseId: phase.id,
          taskId: task.id,
          taskTitle: task.title,
          agentRole: task.agentRole,
          ...(interruption.question ? { question: interruption.question } : {}),
          ...(interruption.requestId ? { requestId: interruption.requestId } : {}),
          ...(interruption.credentialRequest ? { credentialRequest: interruption.credentialRequest } : {}),
          ...(interruption.permission ? { permission: interruption.permission } : {}),
        },
      });
      const interruptedPhaseOutput: MissionPhaseOutput = {
        ...phaseOutput,
        status: 'incomplete',
        tasks: [
          ...phaseOutput.tasks,
          {
            taskId: task.id,
            status: 'pending',
            artifacts: result.artifacts,
            output: task.output,
          },
        ],
      };
      state.outputs.phases.push(interruptedPhaseOutput);
      await this.persistence.updatePhase(ctx, phase.id, { status: 'in_progress' });
      throw new MissionUserInterruptionError({
        plan,
        outputs: {
          ...state.outputs,
          status: interruption.kind === 'user_input' ? 'awaiting_user_input' : 'awaiting_permission',
          pendingInteraction: state.pendingInteraction,
        },
        compensations: state.compensations,
      });
    }

    if (continuation) {
      await this.broadcast({
        type: 'user_input_resolved',
        missionId: ctx.missionId,
        timestamp: Date.now(),
        data: {
          phaseId: phase.id,
          taskId: task.id,
          response: continuation.response.length > 2000
            ? `${continuation.response.slice(0, 1997)}...`
            : continuation.response,
        },
      });
      state.pendingInteraction = undefined;
    }
    if (!savedTask) {
      state.completedTasks.set(taskKey, { phaseId: phase.id, taskId: task.id });
    }

    const completedAt = Date.now();
    const taskStatus = result.incompleteReason ? 'incomplete' : 'completed';
    const recordedOutput = result.incompleteReason && /\buncertain\b|outcome.?unknown/i.test(result.incompleteReason)
      ? result.incompleteReason : result.output;
    await this.persistence.updateTask(ctx, phase.id, task.id, {
      status: taskStatus,
      completedAt,
      output: recordedOutput,
      artifacts: result.artifacts,
    });
    task.status = taskStatus;
    task.completedAt = completedAt;
    task.output = recordedOutput;
    task.artifacts = result.artifacts;
    if (!savedTask) this.persistence.checkpoint(ctx, state);
    if (!savedTask) {
      await this.broadcast({
        type: taskStatus === 'completed' ? 'task_completed' : 'task_incomplete',
        missionId: ctx.missionId,
        timestamp: Date.now(),
        data: {
          phaseId: phase.id,
          taskId: task.id,
          taskTitle: task.title,
          ...agentIdentityForRole(agentRuntime, task.agentRole),
          artifacts: result.artifacts,
          output: sanitizeAgentMessage(result.output, '').text.slice(0, 4_000),
          ...(result.incompleteReason
            ? { error: sanitizeAgentMessage(result.incompleteReason, 'The Agent did not produce a readable result.').text }
            : {}),
          tokensUsed: result.tokensUsed,
          runMetrics: result.runMetrics,
        },
      });
    }
    phaseOutput.tasks.push({ taskId: task.id, status: taskStatus, artifacts: result.artifacts, output: task.output });
    state.compensations.push({ phaseId: phase.id, action: `revert-phase-${phase.id}` });
    completedInPhase.add(task.id);
    state.completedTaskSummaries.set(
      task.id,
      createCompletedTaskSummary(task.id, result.output, result.artifacts, task.requiredActions, task.requiresExternalAction),
    );
    this.syncCompletedTaskSummaries(state);
    this.heartbeat?.();
  }
  /**
   * Runs a phase's pending tasks to completion (the former executePendingTasks
   * closure): selects dependency-ready tasks (via the Mission Director when
   * several are ready), reopens dependencies that finished without producing
   * their declared artifacts, and marks unrunnable tasks failed.
   */
  async runPendingTasks(
    ctx: MissionContext,
    state: MissionRunState,
    phase: Phase,
    phaseOutput: any,
    completedInPhase: Set<string>,
    taskRerunGuidance: Map<string, string>,
  ): Promise<void> {
    const agentRuntime = this.agentRuntime!;
    const plan = state.plan!;
    // Per-phase count of bounded reruns granted to a dependency whose completion
    // did not produce its declared artifact (a missing input). Prevents a
    // dependency that keeps failing to emit its artifact from looping forever.
    const dependencyRerunCounts = new Map<string, number>();
    const buildTaskById = (): Map<string, Task> =>
      new Map(plan.phases.flatMap((entry) => entry.tasks.map((candidate) => [candidate.id, candidate] as [string, Task])));
    // A pending task is blocked by a dependency that finished without
    // producing its declared artifact (a missing input), and that dependency
    // lives in this phase and still has rerun budget left → reopen it so it
    // can produce the artifact. A dependency that ended incomplete or failed
    // is also reopened: a missing input means the source task did not succeed.
    const findMissingInputRerun = (taskById: Map<string, Task>): Task | undefined => {
      const finished = new Set(['completed', 'incomplete', 'failed']);
      for (const candidate of phase.tasks) {
        if (completedInPhase.has(candidate.id) || isRecoveryTask(candidate.id)) continue;
        for (const dependencyId of candidate.dependsOnTaskIds || []) {
          const dependency = taskById.get(dependencyId);
          if (!dependency || !finished.has(String(dependency.status))) continue;
          if (!phase.tasks.includes(dependency)) continue;
          if ((dependencyRerunCounts.get(dependency.id) || 0) >= MAX_DEPENDENCY_INPUT_RERUNS) continue;
          if (dependency.status !== 'completed' || dependencyArtifactGaps(dependency).length > 0) return dependency;
        }
      }
      return undefined;
    };
    while (completedInPhase.size < phase.tasks.length) {
      await this.controlCheckpoint?.();
      const taskById = buildTaskById();
      const terminalTaskIds = [...state.completedTasks.values()].map((task) => task.taskId);
      const completedTaskIds = terminalTaskIds.filter((id) =>
        plan.phases.some((entry) => entry.tasks.some((candidate) => candidate.id === id && candidate.status === 'completed')),
      );
      const pendingTasks = phase.tasks.filter((task) => !completedInPhase.has(task.id));
      const rerunDependency = findMissingInputRerun(taskById);
      const readyTasks = phase.tasks.filter((task) =>
        !completedInPhase.has(task.id)
        && task.status !== 'completed'
        && (task.dependsOnTaskIds || []).every((dependencyId) =>
          (task.id.startsWith(`${phase.id}-amendment-`) ? terminalTaskIds : completedTaskIds).includes(dependencyId),
        )
        // A task is not ready while a dependency that completed without producing
        // its declared artifact is a missing input (recovery tasks are exempt:
        // they exist to repair gaps and run after all phase tasks regardless).
        && (isRecoveryTask(task.id) || missingDependencyInputs(task, taskById).length === 0),
      );
      if (readyTasks.length === 0) {
        if (rerunDependency) {
          const missing = dependencyArtifactGaps(rerunDependency);
          const previousReason = sanitizeAgentMessage(rerunDependency.output || '', '').text.trim();
          const attempt = (dependencyRerunCounts.get(rerunDependency.id) || 0) + 1;
          dependencyRerunCounts.set(rerunDependency.id, attempt);
          completedInPhase.delete(rerunDependency.id);
          state.completedTasks.delete(JSON.stringify([phase.id, rerunDependency.id]));
          state.completedTaskSummaries.delete(rerunDependency.id);
          phaseOutput.tasks = phaseOutput.tasks.filter((entry: { taskId: string }) => entry.taskId !== rerunDependency.id);
          rerunDependency.status = 'pending';
          rerunDependency.completedAt = undefined;
          taskRerunGuidance.set(
            rerunDependency.id,
            [
              missing.length > 0
                ? `This task was reopened because a downstream task needs required artifact(s) it did not produce: ${missing.join(', ')}.`
                : 'This task was reopened because it did not complete successfully and a downstream task needs its result.',
              previousReason ? `The previous attempt reported: ${previousReason.slice(0, 500)}.` : '',
              'Retry with a different approach. Produce the missing result with real content. Do not repeat side-effect actions whose outcome is already recorded; if you cannot produce it, explain the specific blocker.',
            ].filter(Boolean).join(' '),
          );
          logger.warn(
            { missionId: ctx.missionId, phaseId: phase.id, taskId: rerunDependency.id, missing, attempt, max: MAX_DEPENDENCY_INPUT_RERUNS },
            'Reopening a dependency with a missing input for a bounded rerun',
          );
          await agentRuntime.emitMonologue({
            agentRole: 'mission-director',
            phaseId: phase.id,
            taskId: rerunDependency.id,
            thought: `Task "${rerunDependency.title}" finished without providing the input a downstream task needs${missing.length > 0 ? ` (${missing.join(', ')})` : ''}. A missing input means this task did not succeed, so I am retrying it (attempt ${attempt}/${MAX_DEPENDENCY_INPUT_RERUNS}) with a different approach before any downstream task proceeds.`,
            text: `Missing input from "${rerunDependency.title}"; retrying the source task to produce the required result.`,
            data: { rerunTaskId: rerunDependency.id, missing, attempt, reason: 'missing_dependency_input' },
          }).catch((error) => logger.warn({ missionId: ctx.missionId, taskId: rerunDependency.id, error: error instanceof Error ? error.message : String(error) }, 'Failed to broadcast missing-input rerun monologue'));
          this.persistence.checkpoint(ctx, state);
          continue;
        }
        logger.error({ missionId: ctx.missionId, phaseId: phase.id }, 'Mission phase has pending tasks but no dependency-ready task');
        for (const pendingTask of pendingTasks) {
          if (!completedInPhase.has(pendingTask.id)) {
            const taskKey = JSON.stringify([phase.id, pendingTask.id]);
            await this.persistence.updateTask(ctx, phase.id, pendingTask.id, { status: 'failed', completedAt: Date.now(), output: 'No dependency-ready task available' });
            pendingTask.status = 'failed';
            pendingTask.completedAt = Date.now();
            pendingTask.output = 'No dependency-ready task available';
            await this.broadcast({
              type: 'task_failed',
              missionId: ctx.missionId,
              timestamp: Date.now(),
              data: {
                phaseId: phase.id,
                taskId: pendingTask.id,
                taskTitle: pendingTask.title,
                ...agentIdentityForRole(agentRuntime, pendingTask.agentRole),
                error: 'No dependency-ready task available',
              },
            });
            state.completedTasks.set(taskKey, { phaseId: phase.id, taskId: pendingTask.id });
            this.persistence.checkpoint(ctx, state);
            phaseOutput.tasks.push({ taskId: pendingTask.id, status: 'failed' as any, artifacts: pendingTask.artifacts || [] });
            state.compensations.push({ phaseId: phase.id, action: `revert-phase-${phase.id}` });
            completedInPhase.add(pendingTask.id);
            state.completedTaskSummaries.set(
              pendingTask.id,
              createCompletedTaskSummary(pendingTask.id, pendingTask.output, pendingTask.artifacts || [], pendingTask.requiredActions, pendingTask.requiresExternalAction),
            );
          }
        }
        break;
      }
      let task: Task | undefined;
      if (state.pendingInteraction?.phaseId === phase.id) {
        task = readyTasks.find((candidate) => candidate.id === state.pendingInteraction?.taskId);
        if (!task) {
          // The interrupted task is not yet dependency-ready. The Mission
          // Director decides to run another ready task first; emit a single
          // consolidated monologue for this scheduling decision.
          if (readyTasks.length === 1) {
            task = readyTasks[0]!;
            await agentRuntime.emitMonologue({
              agentRole: 'mission-director',
              phaseId: phase.id,
              thought: `The interrupted task "${state.pendingInteraction?.taskId}" is waiting on prerequisites. Only one task is dependency-ready: "${task.id}" (${task.title}). I am selecting it to make progress while the interrupted task becomes ready.`,
              text: `Interrupted task not ready; selecting sole ready task "${task.title}".`,
              data: { interruptedTaskId: state.pendingInteraction?.taskId, selectedTaskId: task.id, selectedTaskTitle: task.title, reason: 'interrupted_not_ready_sole_task' },
            });
          } else {
            try {
              task = await agentRuntime.selectNextTask(
                missionPromptWithMessages(ctx),
                plan,
                phase,
                completedTaskIds,
                [...state.completedTaskSummaries.values()].slice(-10),
              );
              // selectNextTask emits its own monologue; no additional trace needed here
            } catch (err) {
              if (isFatalServiceError(err)) throw err;
              // Director owns the fallback decision with visible reasoning.
              const fallback = readyTasks.find((candidate) => !completedInPhase.has(candidate.id));
              if (!fallback) throw err;
              await agentRuntime.emitMonologue({
                agentRole: 'mission-director',
                phaseId: phase.id,
                thought: `The interrupted task "${state.pendingInteraction?.taskId}" is waiting on prerequisites. Task selection failed: ${err instanceof Error ? err.message : String(err)}. I am falling back to the first dependency-ready task "${fallback.id}" (${fallback.title}) to avoid stalling the phase.`,
                text: `Task selection failed; falling back to "${fallback.title}".`,
                data: { interruptedTaskId: state.pendingInteraction?.taskId, selectedTaskId: fallback.id, selectedTaskTitle: fallback.title, reason: 'selector_failure_fallback', error: err instanceof Error ? err.message : String(err) },
              });
              task = fallback;
            }
          }
        }
      } else {
        if (readyTasks.length === 1) {
          task = readyTasks[0]!;
          // Single ready task: emit a concise selection monologue (selectNextTask
          // would also emit one, but we avoid the round-trip for the trivial case).
          await agentRuntime.emitMonologue({
            agentRole: 'mission-director',
            phaseId: phase.id,
            thought: `Only one task is dependency-ready in phase "${phase.name}": "${task.id}" (${task.title}). Selecting it to keep the phase moving.`,
            text: `Selecting sole ready task "${task.title}".`,
            data: { selectedTaskId: task.id, selectedTaskTitle: task.title, reason: 'sole_ready_task' },
          });
        } else {
          try {
            task = await agentRuntime.selectNextTask(
              missionPromptWithMessages(ctx),
              plan,
              phase,
              completedTaskIds,
              [...state.completedTaskSummaries.values()].slice(-10),
            );
            // selectNextTask emits its own monologue; no additional trace needed here
          } catch (err) {
            if (isFatalServiceError(err)) throw err;
            // Director owns the fallback decision with visible reasoning.
            const fallback = readyTasks.find((candidate) => !completedInPhase.has(candidate.id));
            if (!fallback) throw err;
            await agentRuntime.emitMonologue({
              agentRole: 'mission-director',
              phaseId: phase.id,
              thought: `Task selection failed: ${err instanceof Error ? err.message : String(err)}. I could not get a reasoned selection from the director selector, so I am falling back to the first dependency-ready task "${fallback.id}" (${fallback.title}) to avoid stalling the phase.`,
              text: `Task selection failed; falling back to "${fallback.title}".`,
              data: { selectedTaskId: fallback.id, selectedTaskTitle: fallback.title, reason: 'selector_failure_fallback', error: err instanceof Error ? err.message : String(err) },
            });
            task = fallback;
          }
        }
      }
      if (!task || !readyTasks.some((candidate) => candidate.id === task!.id)) {
        logger.error({ missionId: ctx.missionId, phaseId: phase.id }, 'Mission task selector chose a task that is not ready');
        task = readyTasks.find((t) => !completedInPhase.has(t.id));
        if (!task) {
          // mark all pending as failed
          for (const pendingTask of pendingTasks) {
            if (!completedInPhase.has(pendingTask.id)) {
              const taskKey = JSON.stringify([phase.id, pendingTask.id]);
              await this.persistence.updateTask(ctx, phase.id, pendingTask.id, { status: 'failed', completedAt: Date.now(), output: 'Task selector invalid' });
              pendingTask.status = 'failed';
              pendingTask.completedAt = Date.now();
              pendingTask.output = 'Task selector invalid';
              await this.broadcast({
                type: 'task_failed',
                missionId: ctx.missionId,
                timestamp: Date.now(),
                data: {
                  phaseId: phase.id,
                  taskId: pendingTask.id,
                  taskTitle: pendingTask.title,
                  ...agentIdentityForRole(agentRuntime, pendingTask.agentRole),
                  error: 'Task selector invalid',
                },
              });
              state.completedTasks.set(taskKey, { phaseId: phase.id, taskId: pendingTask.id });
              this.persistence.checkpoint(ctx, state);
              phaseOutput.tasks.push({ taskId: pendingTask.id, status: 'failed' as any, artifacts: pendingTask.artifacts || [] });
              state.compensations.push({ phaseId: phase.id, action: `revert-phase-${phase.id}` });
              completedInPhase.add(pendingTask.id);
              state.completedTaskSummaries.set(
                pendingTask.id,
                createCompletedTaskSummary(pendingTask.id, pendingTask.output, pendingTask.artifacts || [], pendingTask.requiredActions, pendingTask.requiresExternalAction),
              );
            }
          }
          break;
        }
      }
      const progressTimer = setInterval(() => {
        this.heartbeat?.();
        void agentRuntime.emitMonologue({
          agentRole: task!.agentRole,
          phaseId: phase.id,
          taskId: task!.id,
          thought: `Task "${task!.title}" is still running; waiting for the Agent Runtime. No user response has been requested.`,
          text: `Still working on "${task!.title}"; no user response is needed.`,
          data: { status: 'running', kind: 'waiting_for_agent_runtime' },
        }).catch((error) => logger.warn({ missionId: ctx.missionId, taskId: task!.id, error: error instanceof Error ? error.message : String(error) }, 'Failed to broadcast task status'));
      }, 60_000);
      try {
        await this.executeTaskActivity(ctx, state, phase, phaseOutput, completedInPhase, taskRerunGuidance, task, undefined);
        if (task.status !== 'completed' && /\buncertain\b|outcome.?unknown/i.test(task.output || '')) break;
      } catch (err) {
        if (err instanceof MissionUserInterruptionError) throw err;
        if (isFatalServiceError(err)) throw err;
        logger.error({ missionId: ctx.missionId, phaseId: phase.id, taskId: task.id, err: err instanceof Error ? err.message : String(err) }, 'Task execution failed');
        const taskKey = JSON.stringify([phase.id, task.id]);
        const error = err instanceof Error ? err.message : String(err);
        await this.persistence.updateTask(ctx, phase.id, task.id, { status: 'failed', completedAt: Date.now(), output: error });
        task.status = 'failed';
        task.completedAt = Date.now();
        task.output = error;
        await this.broadcast({
          type: 'task_failed',
          missionId: ctx.missionId,
          timestamp: Date.now(),
          data: {
            phaseId: phase.id,
            taskId: task.id,
            taskTitle: task.title,
            ...agentIdentityForRole(agentRuntime, task.agentRole),
            error,
          },
        });
        state.completedTasks.set(taskKey, { phaseId: phase.id, taskId: task.id });
        this.persistence.checkpoint(ctx, state);
        phaseOutput.tasks.push({ taskId: task.id, status: 'failed' as any, artifacts: task.artifacts || [] });
        state.compensations.push({ phaseId: phase.id, action: `revert-phase-${phase.id}` });
        completedInPhase.add(task.id);
        state.completedTaskSummaries.set(
          task.id,
          createCompletedTaskSummary(task.id, task.output, task.artifacts || [], task.requiredActions, task.requiresExternalAction),
        );
      } finally {
        clearInterval(progressTimer);
      }
    }
  }
}
