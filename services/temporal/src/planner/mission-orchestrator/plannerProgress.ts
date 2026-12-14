import { Plan } from '@stage7/shared';
import { logger } from '@stage7/shared';
import type { MissionAgentRuntime } from '../../agent/MissionAgentRuntime';
import { PlannerProgress } from '../MissionPlanner';
import type { MissionContext } from '../MissionOrchestrator';
import { missionPromptWithMessages } from '../MissionExecutor';

const PLANNER_PROGRESS_MIN_INTERVAL_MS = 60_000;

export interface GeneratePlanDeps {
  agentRuntime: MissionAgentRuntime | null;
  reportPlannerProgress: (ctx: MissionContext, progress: PlannerProgress) => Promise<void>;
}

/** generatePlan body: builds the planning prompt and forwards throttled progress. */
export async function generatePlanImpl(deps: GeneratePlanDeps, ctx: MissionContext): Promise<Plan> {
  if (!deps.agentRuntime) {
    throw new Error(`Mission Agent Runtime is not initialized for mission ${ctx.missionId}`);
  }
  const missionPrompt = missionPromptWithMessages(ctx);
  const prompt = ctx.clarificationAnswers && ctx.clarificationAnswers.length > 0
    ? `${missionPrompt}\n\nClarification answers:\n${ctx.clarificationAnswers.map((a, i) => `${i + 1}. ${a}`).join('\n')}`
    : missionPrompt;
  return deps.agentRuntime.generatePlan(prompt, ctx.metadata, async (progress) => {
    await deps.reportPlannerProgress(ctx, progress);
  });
}

export interface ReportPlannerProgressDeps {
  getLastPlannerProgress: () => { key: string; at: number } | null;
  setLastPlannerProgress: (last: { key: string; at: number }) => void;
}

/** reportPlannerProgress body: throttles repeated planner-progress broadcasts. */
export async function reportPlannerProgressImpl(
  deps: ReportPlannerProgressDeps,
  ctx: MissionContext,
  progress: PlannerProgress,
): Promise<void> {
  const key = `${progress.status}|${progress.reason.replace(/\d+/g, '#')}`;
  const now = Date.now();
  const last = deps.getLastPlannerProgress();
  if (
    last
    && last.key === key
    && now - last.at < PLANNER_PROGRESS_MIN_INTERVAL_MS
  ) {
    return;
  }
  deps.setLastPlannerProgress({ key, at: now });
  try {
    await ctx.broadcast({
      type: 'planner_progress',
      missionId: ctx.missionId,
      timestamp: now,
      data: {
        attempt: progress.attempt,
        status: progress.status,
        reason: progress.reason,
        transient: progress.transient,
        agentId: `agent-${ctx.missionId}-planner`,
        agentName: 'Mission Planner',
        agentRole: 'planner',
      },
    });
  } catch (err) {
    logger.warn(
      { missionId: ctx.missionId, err: err instanceof Error ? err.message : String(err) },
      'Failed to report planner progress',
    );
  }
}
