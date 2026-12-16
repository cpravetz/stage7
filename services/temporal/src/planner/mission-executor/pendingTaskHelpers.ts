import { Phase, Task, sanitizeAgentMessage } from '@stage7/shared';
import { logger } from '@stage7/shared';
import { MAX_DEPENDENCY_INPUT_RERUNS, createCompletedTaskSummary } from '../../types/workflow';
import { dependencyArtifactGaps } from '../../agent/TaskResultParser';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import type { MissionExecutor } from '../MissionExecutor';
import { agentIdentityForRole } from './helpers';

export async function reopenMissingDependency(
  host: MissionExecutor,
  ctx: MissionContext,
  state: MissionRunState,
  phase: Phase,
  phaseOutput: any,
  completedInPhase: Set<string>,
  taskRerunGuidance: Map<string, string>,
  dependencyRerunCounts: Map<string, number>,
  rerunDependency: Task,
): Promise<void> {
  const agentRuntime = host.agentRuntime;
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
  host.persistence.checkpoint(ctx, state);
}

export async function markPendingTasksFailed(
  host: MissionExecutor,
  ctx: MissionContext,
  state: MissionRunState,
  phase: Phase,
  phaseOutput: any,
  completedInPhase: Set<string>,
  pendingTasks: Task[],
  message: string,
): Promise<void> {
  const agentRuntime = host.agentRuntime;
  for (const pendingTask of pendingTasks) {
    if (!completedInPhase.has(pendingTask.id)) {
      const taskKey = JSON.stringify([phase.id, pendingTask.id]);
      await host.persistence.updateTask(ctx, phase.id, pendingTask.id, { status: 'failed', completedAt: Date.now(), output: message });
      pendingTask.status = 'failed';
      pendingTask.completedAt = Date.now();
      pendingTask.output = message;
      await host.broadcast({
        type: 'task_failed',
        missionId: ctx.missionId,
        timestamp: Date.now(),
        data: {
          phaseId: phase.id,
          taskId: pendingTask.id,
          taskTitle: pendingTask.title,
          ...agentIdentityForRole(agentRuntime, pendingTask.agentRole),
          error: message,
        },
      });
      state.completedTasks.set(taskKey, { phaseId: phase.id, taskId: pendingTask.id });
      host.persistence.checkpoint(ctx, state);
      phaseOutput.tasks.push({ taskId: pendingTask.id, status: 'failed' as any, artifacts: pendingTask.artifacts || [] });
      state.compensations.push({ phaseId: phase.id, action: `revert-phase-${phase.id}` });
      completedInPhase.add(pendingTask.id);
      state.completedTaskSummaries.set(
        pendingTask.id,
        createCompletedTaskSummary(pendingTask.id, pendingTask.output, pendingTask.artifacts || [], pendingTask.requiredActions, pendingTask.requiresExternalAction),
      );
    }
  }
}
