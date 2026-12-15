import { AgentExecutionPolicy, Plan, Phase, Task } from '@stage7/shared';
import { logger } from '@stage7/shared';
import {
  MISSION_TASK_EXECUTION_POLICY,
  TaskExecutionResult,
} from '../../agent/MissionAgentRuntime';
import { CompletedTaskSummary, MissionTaskCheckpoint } from '../../types/workflow';
import { isFatalServiceError } from '../MissionPersistence';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import type { MissionExecutor } from '../MissionExecutor';
import { MissionUserInterruptionError } from './helpers';

export function continuationForTask(ctx: MissionContext, phase: Phase, task: Task) {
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
  return previousInteraction
    && continuationInteraction
    && previousInteraction.phaseId === phase.id
    && previousInteraction.taskId === task.id
    && ctx.interactionResponse
    ? { response: ctx.interactionResponse, pendingInteraction: continuationInteraction }
    : undefined;
}

export async function runTaskAttempt(
  host: MissionExecutor,
  ctx: MissionContext,
  state: MissionRunState,
  phase: Phase,
  task: Task,
  savedTask: MissionTaskCheckpoint | undefined,
  taskRerunGuidance: Map<string, string>,
  continuation: ReturnType<typeof continuationForTask>,
) {
  const agentRuntime = host.agentRuntime;
  const plan = state.plan!;
  let result: TaskExecutionResult;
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
    host.executionPolicy || MISSION_TASK_EXECUTION_POLICY,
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
  return { result, continuation };
}
