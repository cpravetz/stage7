import { Phase, Task } from '@stage7/shared';
import { TaskExecutionResult } from '../../agent/MissionAgentRuntime';
import { MissionPhaseOutput } from '../../types/workflow';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import type { MissionExecutor } from '../MissionExecutor';
import { MissionUserInterruptionError } from './helpers';
import type { runTaskAttempt } from './taskAttempt';

export async function handleTaskInterruption(
  host: MissionExecutor,
  ctx: MissionContext,
  state: MissionRunState,
  phase: Phase,
  phaseOutput: any,
  task: Task,
  result: TaskExecutionResult,
  continuation: Awaited<ReturnType<typeof runTaskAttempt>>['continuation'],
): Promise<never> {
  const plan = state.plan!;
  const interruption = result.interruption!;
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
  await host.persistence.updateTask(ctx, phase.id, task.id, {
    status: 'pending',
    output: task.output,
  });
  host.persistence.checkpoint(ctx, state);
  // Persist mission state with state.pendingInteraction BEFORE broadcasting the question,
  // so the frontend can immediately fetch the interaction details.
  const missionStartedAt = task.startedAt || Date.now();
  await host.persistence.persistMissionStateOnInterruption(ctx, plan, state.outputs, state.pendingInteraction, missionStartedAt);
  await host.broadcast({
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
  await host.persistence.updatePhase(ctx, phase.id, { status: 'in_progress' });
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
