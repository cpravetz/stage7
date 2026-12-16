import { Plan } from '@stage7/shared';
import type { MissionAgentRuntime } from '../../agent/MissionAgentRuntime';
import {
  CompletedTaskSummary,
  createCompletedTaskSummary,
  MissionTaskCheckpoint,
} from '../../types/workflow';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import { missionPromptWithMessages } from '../MissionExecutor';

export interface ResolveAdoptedPlanDeps {
  agentRuntime: MissionAgentRuntime;
  generatePlan: (ctx: MissionContext) => Promise<Plan>;
}

/**
 * Chooses the adopted plan for this run: a checkpointed plan awaiting a user
 * interaction is re-evaluated against the interaction response, fresh or
 * resumed plans go through evaluatePlanLoad, and otherwise a plan is
 * generated. Sets state.directResponse/directResponseText/retryTaskId from
 * the evaluation. Body verbatim from planMission.
 */
export async function resolveAdoptedPlan(
  deps: ResolveAdoptedPlanDeps,
  ctx: MissionContext,
  state: MissionRunState,
): Promise<{ plan: Plan; planSource: 'loaded' | 'generated' }> {
  let planSource: 'loaded' | 'generated' = 'generated';
  let plan: Plan;
  const hasInteractionResponse = Boolean(ctx.interactionResponse && ctx.interactionResponse.trim().length > 0);

  if (state.pendingInteraction && ctx.resumeCheckpoint?.plan && !hasInteractionResponse) {
    plan = ctx.resumeCheckpoint.plan;
    planSource = 'loaded';
  } else if (state.pendingInteraction && ctx.resumeCheckpoint?.plan && hasInteractionResponse) {
    const evaluation = await deps.agentRuntime.evaluatePlanLoad({
      missionId: ctx.missionId,
      prompt: `${missionPromptWithMessages(ctx)}\n\nReply to pending question: ${ctx.interactionResponse}`,
      context: ctx.metadata,
      existingPlan: ctx.resumeCheckpoint.plan,
      isResume: true,
    });
    state.directResponse = evaluation.disposition === 'direct_response';
    state.directResponseText = evaluation.response || '';
    state.retryTaskId = evaluation.disposition === 'retry_task' ? evaluation.taskId : undefined;
    if (evaluation.loadExisting && evaluation.plan) {
      plan = evaluation.plan;
      planSource = 'loaded';
    } else if (evaluation.disposition === 'regenerate_plan') {
      plan = await deps.generatePlan(ctx);
    } else {
      plan = ctx.resumeCheckpoint.plan;
      planSource = 'loaded';
    }
  } else {
    if (!ctx.userMessages?.length && !ctx.resumePlan && !ctx.resumeCheckpoint?.plan) {
      plan = await deps.generatePlan(ctx);
    } else {
      const evaluation = await deps.agentRuntime.evaluatePlanLoad({
        missionId: ctx.missionId,
        prompt: missionPromptWithMessages(ctx),
        context: ctx.metadata,
        existingPlan: ctx.resumePlan || ctx.resumeCheckpoint?.plan,
        isResume: !!(ctx.resumePlan || ctx.resumeCheckpoint?.plan),
      });
      state.directResponse = evaluation.disposition === 'direct_response';
      state.directResponseText = evaluation.response || '';
      state.retryTaskId = evaluation.disposition === 'retry_task' ? evaluation.taskId : undefined;
      if (evaluation.disposition === 'direct_response') {
        plan = (evaluation.plan || ctx.resumePlan || ctx.resumeCheckpoint?.plan || ({
          summary: 'Conversational response; no mission work is required.',
          requiresClarification: false,
          clarificationQuestions: [],
          clarificationAnswers: [],
          phases: [],
        } as unknown as Plan));
        planSource = 'loaded';
      } else if (evaluation.disposition === 'retry_task' && evaluation.taskId) {
        const retryPlan = evaluation.plan || ctx.resumePlan || ctx.resumeCheckpoint?.plan;
        plan = retryPlan
          ? (retryPlan as unknown as Plan)
          : await deps.generatePlan(ctx);
        planSource = 'loaded';
      } else if (evaluation.loadExisting && evaluation.plan) {
        plan = evaluation.plan;
        planSource = 'loaded';
      } else {
        plan = await deps.generatePlan(ctx);
      }
    }
  }
  return { plan, planSource };
}

/**
 * Restores completed-task/phase state from the resume checkpoint and the
 * adopted plan, rebuilds completed-task summaries, and reopens the retry
 * task when one was identified. Returns the completed-task summaries to
 * mirror on the orchestrator. Body verbatim from planMission.
 */
export function restoreCompletedState(
  ctx: MissionContext,
  state: MissionRunState,
  plan: Plan,
): CompletedTaskSummary[] {
  state.completedTasks = new Map<string, MissionTaskCheckpoint>(
    (ctx.resumeCheckpoint?.completedTasks || []).map((checkpoint) => [
      JSON.stringify([checkpoint.phaseId, checkpoint.taskId]),
      checkpoint,
    ]),
  );
  for (const phase of plan.phases) {
    for (const task of phase.tasks) {
      if (task.status === 'completed') {
        state.completedTasks.set(
          JSON.stringify([phase.id, task.id]),
          { phaseId: phase.id, taskId: task.id },
        );
      }
    }
    if (phase.status === 'completed'
      && phase.tasks.length > 0
      && phase.tasks.every((task) => task.status === 'completed')) {
      state.completedPhases.add(phase.id);
    }
  }
  state.completedTaskSummaries = new Map<string, CompletedTaskSummary>();
  for (const completedPhase of plan.phases) {
    for (const completedTask of completedPhase.tasks) {
      if (
        completedTask.status === 'completed'
        && (completedTask.output || completedTask.artifacts.length > 0)
      ) {
        state.completedTaskSummaries.set(
          completedTask.id,
          createCompletedTaskSummary(
            completedTask.id,
            completedTask.output || '',
            completedTask.artifacts,
            completedTask.requiredActions,
            completedTask.requiresExternalAction,
          ),
        );
      }
    }
  }
  let completedTaskSummaries = [...state.completedTaskSummaries.values()];
  state.completedPhases = new Set([
    ...(ctx.resumeCheckpoint?.completedPhases || []),
    ...plan.phases
      .filter((phase) => phase.status === 'completed'
        || (phase.tasks.length > 0 && phase.tasks.every((task) => task.status === 'completed')))
        .map((phase) => phase.id),
  ]);
  if (state.retryTaskId) {
    for (const phase of plan.phases) {
      const retryTask = phase.tasks.find((task) => task.id === state.retryTaskId);
      if (retryTask) {
        state.completedTasks.delete(JSON.stringify([phase.id, state.retryTaskId]));
        state.completedTaskSummaries.delete(state.retryTaskId);
        state.completedPhases.delete(phase.id);
        retryTask.status = 'pending';
        retryTask.output = undefined;
        retryTask.artifacts = [];
        retryTask.completedAt = undefined;
        phase.status = 'in_progress';
        break;
      }
    }
    completedTaskSummaries = [...state.completedTaskSummaries.values()];
  }
  return completedTaskSummaries;
}
