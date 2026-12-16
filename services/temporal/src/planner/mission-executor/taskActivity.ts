import { Phase, Task, sanitizeAgentMessage } from '@stage7/shared';
import { createCompletedTaskSummary, MissionTaskCheckpoint } from '../../types/workflow';
import { isFatalServiceError } from '../MissionPersistence';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import type { MissionExecutor } from '../MissionExecutor';
import { MissionUserInterruptionError, agentIdentityForRole } from './helpers';
import { runTaskAttempt, continuationForTask } from './taskAttempt';
import { handleTaskInterruption } from './taskInterruption';

/**
 * Executes a single mission task (the former executeTask closure): runs the
 * agent, handles interruption/continuation and failure bookkeeping, and
 * records results into the phase output and checkpoint state. Throws
 * MissionUserInterruptionError when the task pauses for the user.
 */
export async function executeTaskActivityImpl(
  host: MissionExecutor,
  ctx: MissionContext,
  state: MissionRunState,
  phase: Phase,
  phaseOutput: any,
  completedInPhase: Set<string>,
  taskRerunGuidance: Map<string, string>,
  task: Task,
  savedTask: MissionTaskCheckpoint | undefined,
): Promise<void> {
  const agentRuntime = host.agentRuntime;
  const plan = state.plan!;
  host.heartbeat?.();
    const taskKey = JSON.stringify([phase.id, task.id]);
    if (!savedTask) {
      const startedAt = Date.now();
      await host.broadcast({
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
      await host.persistence.updateTask(ctx, phase.id, task.id, { status: 'in_progress', startedAt });
      task.status = 'in_progress';
      task.startedAt = startedAt;
    }
  const continuation = continuationForTask(ctx, phase, task);
  let attempt: Awaited<ReturnType<typeof runTaskAttempt>>;
  try {
    attempt = await runTaskAttempt(host, ctx, state, phase, task, savedTask, taskRerunGuidance, continuation);
  } catch (err) {
    if (err instanceof MissionUserInterruptionError) throw err;
    if (isFatalServiceError(err)) throw err;
    if (!savedTask) {
      const error = err instanceof Error ? err.message : String(err);
      const completedAt = Date.now();
      try {
        await host.persistence.updateTask(ctx, phase.id, task.id, { status: 'failed', completedAt, output: error });
      } catch (e) {
        if (isFatalServiceError(e)) throw e;
      }
      task.status = 'failed';
      task.completedAt = completedAt;
      task.output = error;
      await host.broadcast({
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
        host.persistence.checkpoint(ctx, state);
      }
      phaseOutput.tasks.push({ taskId: task.id, status: 'failed' as any, artifacts: task.artifacts || [] });
      state.compensations.push({ phaseId: phase.id, action: `revert-phase-${phase.id}` });
      completedInPhase.add(task.id);
      state.completedTaskSummaries.set(
        task.id,
        createCompletedTaskSummary(task.id, task.output || error, task.artifacts || [], task.requiredActions, task.requiresExternalAction),
      );
      host.syncCompletedTaskSummaries(state);
      return;
    }
    throw err;
  }
  const { result } = attempt;
  if (result.interruption) {
    await handleTaskInterruption(host, ctx, state, phase, phaseOutput, task, plan, result, continuation);
  }
    if (continuation) {
      await host.broadcast({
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
    await host.persistence.updateTask(ctx, phase.id, task.id, {
      status: taskStatus,
      completedAt,
      output: recordedOutput,
      artifacts: result.artifacts,
    });
    task.status = taskStatus;
    task.completedAt = completedAt;
    task.output = recordedOutput;
    task.artifacts = result.artifacts;
    if (!savedTask) host.persistence.checkpoint(ctx, state);
    if (!savedTask) {
      await host.broadcast({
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
    host.syncCompletedTaskSummaries(state);
    host.heartbeat?.();
}
