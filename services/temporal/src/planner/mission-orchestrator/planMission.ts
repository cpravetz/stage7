import { Plan } from '@stage7/shared';
import { MissionAgentRuntime } from '../../agent/MissionAgentRuntime';
import type { CompletedTaskSummary } from '../../types/workflow';
import type { MissionPersistence, MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import { resolveAdoptedPlan, restoreCompletedState } from './planResolution';
import { normalizeAdoptedPlan } from './planNormalization';

export interface PlanMissionDeps {
  persistence: MissionPersistence;
  setAgentRuntime: (agentRuntime: MissionAgentRuntime) => void;
  setCurrentPlan: (plan: Plan) => void;
  setCompletedTaskSummaries: (summaries: CompletedTaskSummary[]) => void;
  generatePlan: (ctx: MissionContext) => Promise<Plan>;
}

/**
 * planMission body: control checkpoint, create the agent runtime, broadcast
 * planner_started, adopt a plan (loaded or generated), restore completed
 * state, then normalize/persist/broadcast the adopted plan. The runtime is
 * handed back to the orchestrator via setAgentRuntime before any plan
 * evaluation so generatePlan sees the initialized runtime, as before.
 */
export async function planMissionImpl(
  deps: PlanMissionDeps,
  ctx: MissionContext,
  state: MissionRunState,
): Promise<void> {
  const plannerAgentId = `agent-${ctx.missionId}-planner`;
  await ctx.controlCheckpoint?.();

  const agentRuntime = new MissionAgentRuntime({
    missionId: ctx.missionId,
    tenantId: ctx.tenantId || 'tenant-1',
    metadata: ctx.metadata,
    agentRuntimeUrl: ctx.agentRuntimeUrl,
    broadcast: ctx.broadcastAll,
  });
  deps.setAgentRuntime(agentRuntime);

  await ctx.broadcast({
    type: 'planner_started',
    missionId: ctx.missionId,
    timestamp: Date.now(),
    data: {
      prompt: ctx.prompt,
      agentId: plannerAgentId,
      agentName: 'Mission Planner',
      agentRole: 'planner',
      status: 'planning',
    },
  });

  const { plan, planSource } = await resolveAdoptedPlan(
    { agentRuntime, generatePlan: deps.generatePlan },
    ctx,
    state,
  );
  state.plan = plan;
  deps.setCurrentPlan(plan);
  if (state.directResponse) return;
  deps.setCompletedTaskSummaries(restoreCompletedState(ctx, state, plan));
  await normalizeAdoptedPlan(
    { agentRuntime, persistence: deps.persistence, setCurrentPlan: deps.setCurrentPlan },
    ctx,
    state,
    plan,
    planSource,
    plannerAgentId,
  );
}
