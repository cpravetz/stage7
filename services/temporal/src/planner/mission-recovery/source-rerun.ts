import { Phase, Plan, Task, sanitizeAgentMessage } from '@stage7/shared';
import { MISSION_TASK_EXECUTION_POLICY } from '../../agent/MissionAgentRuntime';
import { createCompletedTaskSummary, MissionPhaseOutput } from '../../types/workflow';
import { isFatalServiceError } from '../MissionPersistence';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import { MissionUserInterruptionError, agentIdentityForRole } from '../MissionExecutor';
import { MAX_SOURCE_TASK_RERUNS } from './helpers';
import type { MissionRecovery } from './MissionRecovery';

/**
 * Reruns the source task behind a missing-input gap with fresh guidance, updating
 * task/phase persistence, outputs, broadcasts, and checkpoints in place.
 * Returns the updated lastRecoveryIssue; caller continues the recovery loop.
 */
export async function rerunMissingInputSourceTask(
  self: MissionRecovery,
  ctx: MissionContext,
  state: MissionRunState,
  plan: Plan,
  missingInputSource: { phase: Phase; task: Task },
  gaps: string[],
  sourceTaskRerunCounts: Map<string, number>,
  lastRecoveryIssue: string,
): Promise<string> {
  const agentRuntime = self.agentRuntime;
  const { phase: sourcePhase, task: sourceTask } = missingInputSource;
  const attempt = (sourceTaskRerunCounts.get(sourceTask.id) || 0) + 1;
  sourceTaskRerunCounts.set(sourceTask.id, attempt);
  const previousReason = sanitizeAgentMessage(sourceTask.output || '', '').text.trim();
  const sourceKey = JSON.stringify([sourcePhase.id, sourceTask.id]);
  state.completedTasks.delete(sourceKey);
  state.completedTaskSummaries.delete(sourceTask.id);
  state.completedPhases.delete(sourcePhase.id);
  sourceTask.status = 'pending';
  sourceTask.completedAt = undefined;
  sourcePhase.status = 'in_progress';
  let sourceOutput = (state.outputs.phases as MissionPhaseOutput[])
    .find((candidate) => candidate.phaseId === sourcePhase.id);
  if (!sourceOutput) {
    sourceOutput = { phaseId: sourcePhase.id, name: sourcePhase.name, status: 'incomplete', tasks: [] };
    (state.outputs.phases as MissionPhaseOutput[]).push(sourceOutput);
  }
  sourceOutput.status = 'incomplete';
  sourceOutput.tasks = sourceOutput.tasks.filter((entry) => entry.taskId !== sourceTask.id);
  await self.persistence.updateTask(ctx, sourcePhase.id, sourceTask.id, { status: 'pending' });
  await self.persistence.updatePhase(ctx, sourcePhase.id, { status: 'in_progress' });
  const sourceGuidance = [
    `This task is being retried because its earlier result did not satisfy the mission requirement and a dependent step needs its output.`,
    previousReason ? `The previous attempt reported: ${previousReason.slice(0, 500)}.` : 'The previous attempt produced no usable result.',
    'Use a different approach: produce the required result or deliverable with real content, or work around the obstacle.',
    'Do not return internal data (tool manifests, plans, or receipts) as the task result; report the outcome in plain language.',
    'Do not repeat side-effect actions whose outcome is already recorded or uncertain.',
  ].filter(Boolean).join(' ');
  await agentRuntime.emitMonologue({
    agentRole: 'mission-director',
    phaseId: sourcePhase.id,
    taskId: sourceTask.id,
    thought: `The mission cannot be verified because task "${sourceTask.title}" did not actually produce its result (attempt ${attempt}/${MAX_SOURCE_TASK_RERUNS}). A missing input means the earlier task was not successful, so I am retrying that source task with a different prompt rather than failing the mission.`,
    text: `Retrying source task "${sourceTask.title}" to produce the missing result.`,
    data: { rerunTaskId: sourceTask.id, attempt, reason: 'missing_input_retry_source_task', gaps },
  });
  try {
    const rerunResult = await agentRuntime.executeTask(
      state.sharedMissionAgentId,
      sourceTask,
      sourcePhase,
      plan,
      false,
      ctx.executionPolicy || MISSION_TASK_EXECUTION_POLICY,
      [...state.completedTaskSummaries.values()],
      sourceGuidance,
      undefined,
      ctx.prompt,
      ctx.userMessages,
    );
    if (rerunResult.interruption) {
      const interruption = rerunResult.interruption;
      state.pendingInteraction = {
        kind: interruption.kind,
        phaseId: sourcePhase.id,
        taskId: sourceTask.id,
        taskTitle: sourceTask.title,
        agentRole: sourceTask.agentRole,
        ...(interruption.question ? { question: interruption.question } : {}),
        ...(interruption.credentialRequest ? { credentialRequest: interruption.credentialRequest } : {}),
        ...(interruption.requestId ? { requestId: interruption.requestId } : {}),
        ...(interruption.permission ? { permission: interruption.permission } : {}),
        actionReceipts: rerunResult.actionReceipts || [],
        resumeCount: 0,
      };
      sourceTask.status = 'pending';
      sourceTask.output = interruption.question || interruption.permission?.explanation || 'Mission is waiting for your response.';
      await self.persistence.updateTask(ctx, sourcePhase.id, sourceTask.id, {
        status: 'pending',
        output: sourceTask.output,
      });
      sourceOutput.tasks.push({
        taskId: sourceTask.id,
        status: 'pending',
        artifacts: rerunResult.artifacts,
        output: sourceTask.output,
      });
      await self.persistence.persistMissionStateOnInterruption(ctx, plan, state.outputs, state.pendingInteraction, sourceTask.startedAt || Date.now());
      await self.broadcast({
        type: interruption.kind === 'user_input' ? 'question_asked' : 'permission_required',
        missionId: ctx.missionId,
        timestamp: Date.now(),
        data: {
          phaseId: sourcePhase.id,
          taskId: sourceTask.id,
          taskTitle: sourceTask.title,
          agentRole: sourceTask.agentRole,
          ...(interruption.question ? { question: interruption.question } : {}),
          ...(interruption.requestId ? { requestId: interruption.requestId } : {}),
          ...(interruption.credentialRequest ? { credentialRequest: interruption.credentialRequest } : {}),
          ...(interruption.permission ? { permission: interruption.permission } : {}),
        },
      });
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
    const rerunStatus = rerunResult.incompleteReason ? 'incomplete' : 'completed';
    const completedAt = Date.now();
    sourceTask.status = rerunStatus;
    sourceTask.completedAt = completedAt;
    sourceTask.output = rerunResult.output;
    sourceTask.artifacts = rerunResult.artifacts;
    await self.persistence.updateTask(ctx, sourcePhase.id, sourceTask.id, {
      status: rerunStatus,
      completedAt,
      output: rerunResult.output,
      artifacts: rerunResult.artifacts,
    });
    sourceOutput.tasks.push({
      taskId: sourceTask.id,
      status: rerunStatus,
      artifacts: rerunResult.artifacts,
      output: rerunResult.output,
    });
    if (rerunStatus === 'completed') {
      state.completedTasks.set(sourceKey, { phaseId: sourcePhase.id, taskId: sourceTask.id });
      sourcePhase.status = 'completed';
      sourceOutput.status = 'completed';
      state.completedPhases.add(sourcePhase.id);
    }
    state.completedTaskSummaries.set(
      sourceTask.id,
      createCompletedTaskSummary(
        sourceTask.id,
        rerunResult.output,
        rerunResult.artifacts,
        sourceTask.requiredActions,
        sourceTask.requiresExternalAction,
      ),
    );
    await self.broadcast({
      type: rerunStatus === 'completed' ? 'task_completed' : 'task_incomplete',
      missionId: ctx.missionId,
      timestamp: completedAt,
      data: {
        phaseId: sourcePhase.id,
        taskId: sourceTask.id,
        taskTitle: sourceTask.title,
        ...agentIdentityForRole(agentRuntime, sourceTask.agentRole),
        artifacts: rerunResult.artifacts,
        output: sanitizeAgentMessage(rerunResult.output, '').text.slice(0, 4_000),
        ...(rerunResult.incompleteReason
          ? { error: sanitizeAgentMessage(rerunResult.incompleteReason, 'The Agent did not produce a readable result.').text }
          : {}),
        tokensUsed: rerunResult.tokensUsed,
      },
    });
    lastRecoveryIssue = rerunResult.incompleteReason || '';
  } catch (rerunError) {
    if (rerunError instanceof MissionUserInterruptionError) throw rerunError;
    if (isFatalServiceError(rerunError)) throw rerunError;
    lastRecoveryIssue = rerunError instanceof Error ? rerunError.message : String(rerunError);
  }
  self.persistence.checkpoint(ctx, state);
  await self.controlCheckpoint?.();
  return lastRecoveryIssue;
}
