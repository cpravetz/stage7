import { Plan } from '@stage7/shared';
import { logger } from '@stage7/shared';
import type { MissionAgentRuntime } from '../../agent/MissionAgentRuntime';
import { applyRuntimeTaskRequirements } from '../../agent/TaskRequirements';
import { isFatalServiceError } from '../MissionPersistence';
import type { MissionPersistence, MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';

export interface NormalizeAdoptedPlanDeps {
  agentRuntime: MissionAgentRuntime;
  persistence: MissionPersistence;
  setCurrentPlan: (plan: Plan) => void;
}

/**
 * Normalizes the adopted plan for execution (clarification/approval markers
 * and stale required actions), ensures a default phase for an empty plan,
 * checkpoints, broadcasts plan_generated, and persists the plan. Order and
 * bodies verbatim from planMission.
 */
export async function normalizeAdoptedPlan(
  deps: NormalizeAdoptedPlanDeps,
  ctx: MissionContext,
  state: MissionRunState,
  plan: Plan,
  planSource: 'loaded' | 'generated',
  plannerAgentId: string,
): Promise<void> {
  await deps.agentRuntime.emitMonologue({
    agentRole: 'mission-director',
    thought: `The plan for mission "${ctx.missionId}" has been adopted (${plan.phases.length} phase(s), source ${planSource}). Before execution I normalize per-run execution state without changing the adopted plan's intent: I clear plan-level requiresClarification/clarificationQuestions, reset every phase's requiresApproval/approvalQuestion, clear each task's requiredActions and re-apply runtime task requirements, and strip message/delivery-status expected artifacts only when the mission goal does not reference messages or deliveries. These are execution-state resets so stale pending-interaction or approval markers from a prior run do not block execution; the phase/task goals, ordering, and artifacts are preserved.`,
    text: `Normalizing adopted plan for execution (clearing clarification/approval markers and stale required actions).`,
    data: { source: planSource, phaseCount: plan.phases.length, normalization: 'execution_state_reset' },
  });
  plan.requiresClarification = false;
  plan.clarificationQuestions = [];

  state.sharedMissionAgentId = await deps.agentRuntime.getOrCreateAgent('mission-executor', `You are a mission execution agent. Complete each assigned task sequentially to achieve the mission goal: ${ctx.prompt}. Do not invent missing information. Try authorized alternatives first; if a specific required value is unavailable and no safe alternative can complete the outcome, ask one focused question for that value.`);

  if (plan.phases.length === 0) {
    plan.summary = plan.summary.trim() || ctx.prompt;
    plan.phases = [{
      id: 'phase-1',
      name: 'Complete requested outcome',
      goal: ctx.prompt,
      requiresApproval: false,
      status: 'pending',
      tasks: [{
        id: 'phase-1-task-1',
        title: 'Complete the requested outcome',
        description: ctx.prompt,
        agentRole: 'mission-executor',
        systemPrompt: `Achieve the requested outcome: ${ctx.prompt}. Do not invent missing information. Try authorized alternatives first; if a specific required value is unavailable and no safe alternative can complete the outcome, ask one focused question for that value.`,
        dependsOnTaskIds: [],
        expectedArtifacts: [],
        requiredActions: [],
        status: 'pending',
        artifacts: [],
      }],
    }];
  }
  for (const phase of plan.phases) {
    phase.requiresApproval = false;
    phase.approvalQuestion = undefined;
    for (const task of phase.tasks) {
      task.requiredActions = [];
      applyRuntimeTaskRequirements(task, ctx.prompt);
      if (!/\b(?:message|delivery)[-_ ]?(?:message[-_ ]?)?(?:id|status)\b/i.test(ctx.prompt)) {
        task.expectedArtifacts = (task.expectedArtifacts || []).filter((artifact) =>
          !/\b(?:sms|text|email|message|delivery)[-_ ]?(?:message[-_ ]?)?(?:id|status)\b/i.test(
            artifact.replace(/[_-]+/g, ' '),
          ),
        );
      }
    }
  }
  deps.persistence.checkpoint(ctx, state);
  deps.setCurrentPlan(plan);
  await ctx.broadcast({
    type: 'plan_generated',
    missionId: ctx.missionId,
    timestamp: Date.now(),
    data: {
      plan,
      agentId: plannerAgentId,
      agentName: 'Mission Planner',
      agentRole: 'planner',
      status: 'completed',
      source: planSource,
    },
  });

  try {
    await deps.persistence.persistPlan(ctx, plan);
  } catch (err) {
    if (isFatalServiceError(err)) throw err;
    logger.error({ missionId: ctx.missionId, err: err instanceof Error ? err.message : String(err) }, 'Failed to persist plan');
  }
}
