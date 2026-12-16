import { Phase, Task } from '@stage7/shared';
import { logger } from '@stage7/shared';
import { dependencyArtifactGaps, missingDependencyInputs } from '../../agent/TaskResultParser';
import {
  MAX_DEPENDENCY_INPUT_RERUNS,
  createCompletedTaskSummary,
  isRecoveryTask,
} from '../../types/workflow';
import { isFatalServiceError } from '../MissionPersistence';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import type { MissionExecutor } from '../MissionExecutor';
import { MissionUserInterruptionError, agentIdentityForRole } from './helpers';
import { selectNextReadyTask } from './taskSelection';
import { markPendingTasksFailed, reopenMissingDependency } from './pendingTaskHelpers';

/**
 * Runs a phase's pending tasks to completion (the former executePendingTasks
 * closure): selects dependency-ready tasks (via the Mission Director when
 * several are ready), reopens dependencies that finished without producing
 * their declared artifacts, and marks unrunnable tasks failed.
 */
export async function runPendingTasksImpl(
  host: MissionExecutor,
  ctx: MissionContext,
  state: MissionRunState,
  phase: Phase,
  phaseOutput: any,
  completedInPhase: Set<string>,
  taskRerunGuidance: Map<string, string>,
): Promise<void> {
    const agentRuntime = host.agentRuntime;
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
      await host.controlCheckpoint?.();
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
          await reopenMissingDependency(host, ctx, state, phase, phaseOutput, completedInPhase, taskRerunGuidance, dependencyRerunCounts, rerunDependency);
          continue;
        }
        logger.error({ missionId: ctx.missionId, phaseId: phase.id }, 'Mission phase has pending tasks but no dependency-ready task');
        await markPendingTasksFailed(host, ctx, state, phase, phaseOutput, completedInPhase, pendingTasks, 'No dependency-ready task available');
        break;
      }
      let task = await selectNextReadyTask(host, ctx, state, plan, phase, completedInPhase, readyTasks, completedTaskIds);
      if (!task || !readyTasks.some((candidate) => candidate.id === task!.id)) {
        logger.error({ missionId: ctx.missionId, phaseId: phase.id }, 'Mission task selector chose a task that is not ready');
        task = readyTasks.find((t) => !completedInPhase.has(t.id));
        if (!task) {
          await markPendingTasksFailed(host, ctx, state, phase, phaseOutput, completedInPhase, pendingTasks, 'Task selector invalid');
          break;
        }
      }
      const progressTimer = setInterval(() => {
        host.heartbeat?.();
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
        await host.executeTaskActivity(ctx, state, phase, phaseOutput, completedInPhase, taskRerunGuidance, task, undefined);
        if (task.status !== 'completed' && /\buncertain\b|outcome.?unknown/i.test(task.output || '')) break;
      } catch (err) {
        if (err instanceof MissionUserInterruptionError) throw err;
        if (isFatalServiceError(err)) throw err;
        logger.error({ missionId: ctx.missionId, phaseId: phase.id, taskId: task.id, err: err instanceof Error ? err.message : String(err) }, 'Task execution failed');
        const taskKey = JSON.stringify([phase.id, task.id]);
        const error = err instanceof Error ? err.message : String(err);
        await host.persistence.updateTask(ctx, phase.id, task.id, { status: 'failed', completedAt: Date.now(), output: error });
        task.status = 'failed';
        task.completedAt = Date.now();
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
        state.completedTasks.set(taskKey, { phaseId: phase.id, taskId: task.id });
        host.persistence.checkpoint(ctx, state);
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
