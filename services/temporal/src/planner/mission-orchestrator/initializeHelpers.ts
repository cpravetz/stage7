import { Plan } from '@stage7/shared';
import type { MissionAgentRuntime } from '../../agent/MissionAgentRuntime';
import { CompletedTaskSummary } from '../../types/workflow';
import type { MissionPersistence, MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import { MissionExecutor } from '../MissionExecutor';
import { MissionPhaseRecovery } from '../MissionPhaseRecovery';
import { MissionRecovery } from '../MissionRecovery';

export interface InitializeHelpersDeps {
  agentRuntime: MissionAgentRuntime;
  persistence: MissionPersistence;
  ctx: MissionContext;
  state: MissionRunState;
  setCurrentPlan: (plan: Plan) => void;
  getPhaseRecovery: () => MissionPhaseRecovery | null;
  completedTaskSummaries: CompletedTaskSummary[];
  onCompletedTaskSummariesChanged: (summaries: CompletedTaskSummary[]) => void;
  evaluateMissionCompletion: (ctx: any, plan: any, outputs: any) => Promise<any>;
}

export interface InitializedHelpers {
  executor: MissionExecutor;
  phaseRecovery: MissionPhaseRecovery;
  missionRecovery: MissionRecovery;
  /** MissionRecovery's own evaluateMissionCompletion, bound before the
   * orchestrator callback is installed, so the orchestrator method can
   * delegate without recursing through itself. */
  missionRecoveryEvaluate: (ctx: any, plan: any, outputs: any) => Promise<any>;
}

/**
 * Constructs the per-run helpers (executor, phase recovery, mission
 * recovery) with the same wiring as the former initializeHelpers body.
 * Afterwards MissionRecovery.evaluateMissionCompletion is replaced with the
 * orchestrator's late-binding callback, so calls from the recovery loop go
 * through the orchestrator instance (and any test spy installed on it),
 * exactly as they did when both methods lived on MissionOrchestrator.
 */
export function initializeHelpersImpl(deps: InitializeHelpersDeps): InitializedHelpers {
  const { ctx, state } = deps;
  const executor = new MissionExecutor({
    agentRuntime: deps.agentRuntime,
    persistence: deps.persistence,
    ctx,
    broadcast: ctx.broadcast,
    controlCheckpoint: ctx.controlCheckpoint,
    heartbeat: ctx.heartbeat,
    executionPolicy: ctx.executionPolicy,
    recoverPhase: (recoverCtx, recoverState, phaseRun, phaseOutput, completedInPhase, taskRerunGuidance) =>
      deps.getPhaseRecovery()!.recoverPhase(recoverCtx, recoverState, phaseRun, phaseOutput, completedInPhase, taskRerunGuidance),
    onCompletedTaskSummariesChanged: deps.onCompletedTaskSummariesChanged,
  });

  const phaseRecovery = new MissionPhaseRecovery({
    agentRuntime: deps.agentRuntime,
    persistence: deps.persistence,
    executor,
    ctx,
    state,
    plan: state.plan!,
    currentPlan: deps.setCurrentPlan,
    completedTaskSummaries: deps.completedTaskSummaries,
    broadcast: ctx.broadcast,
    controlCheckpoint: ctx.controlCheckpoint,
    heartbeat: ctx.heartbeat,
  });

  const missionRecovery = new MissionRecovery({
    agentRuntime: deps.agentRuntime,
    persistence: deps.persistence,
    executor,
    ctx,
    state,
    plan: state.plan!,
    currentPlan: deps.setCurrentPlan,
    completedTaskSummaries: deps.completedTaskSummaries,
    broadcast: ctx.broadcast,
    controlCheckpoint: ctx.controlCheckpoint,
    heartbeat: ctx.heartbeat,
  });

  const missionRecoveryEvaluate = MissionRecovery.prototype.evaluateMissionCompletion.bind(missionRecovery);
  (missionRecovery as any).evaluateMissionCompletion = deps.evaluateMissionCompletion;

  return { executor, phaseRecovery, missionRecovery, missionRecoveryEvaluate };
}
