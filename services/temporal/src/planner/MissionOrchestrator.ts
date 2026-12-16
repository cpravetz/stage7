import {
  AgentExecutionPolicy,
  Plan,
} from '@stage7/shared';
import { logger } from '@stage7/shared';
import { MissionAgentRuntime } from '../agent/MissionAgentRuntime';
import {
  CompletedTaskSummary,
  MissionActivityCheckpoint,
} from '../types/workflow';
import { PlannerProgress } from './MissionPlanner';
import { MissionPersistence } from './MissionPersistence';
import type { MissionRunState } from './MissionPersistence';
import { MissionUserInterruptionError } from './MissionExecutor';
import type { MissionExecutor } from './MissionExecutor';
import type { MissionPhaseRecovery } from './MissionPhaseRecovery';
import type { MissionRecovery } from './MissionRecovery';
import {
  applyCompletionOutcome,
  broadcastDirectResponse,
  createRunState,
} from './mission-orchestrator/runFinalization';
import type { MissionRecoveryOutcome } from './mission-orchestrator/runFinalization';
import { planMissionImpl } from './mission-orchestrator/planMission';
import { initializeHelpersImpl } from './mission-orchestrator/initializeHelpers';
import {
  evaluateMissionCompletionVia,
  recoverMissionVia,
} from './mission-orchestrator/recoveryDelegation';
import type {
  EvaluateMissionCompletionCtx,
  EvaluateMissionCompletionOutputs,
  EvaluateMissionCompletionResult,
  RecoveryDelegationHost,
} from './mission-orchestrator/recoveryDelegation';
import { handleUserMessageImpl } from './mission-orchestrator/userMessage';
import {
  generatePlanImpl,
  reportPlannerProgressImpl,
} from './mission-orchestrator/plannerProgress';

export interface MissionContext {
  missionId: string;
  prompt: string;
  tenantId?: string;
  assistantId?: string;
  metadata?: Record<string, unknown>;
  retryGuidance?: string;
  agentRuntimeUrl?: string;
  persistenceUrl: string;
  gatewayUrl: string;
  broadcast: (event: { type: string; missionId: string; timestamp: number; data?: any }) => Promise<void>;
  broadcastAll: (event: { type: string; timestamp: number; data?: any }) => Promise<void>;
  waitForApproval: (phaseId: string, question: string) => Promise<{ approved: boolean; reason?: string }>;
  resumePlan?: Plan;
  resumeCheckpoint?: MissionActivityCheckpoint;
  clarificationAnswers?: string[];
  interactionResponse?: string;
  userMessages?: string[];
  executionPolicy?: AgentExecutionPolicy;
  onCheckpoint?: (checkpoint: MissionActivityCheckpoint) => void;
  heartbeat?: () => void;
  controlCheckpoint?: () => Promise<void>;
}

export class MissionOrchestrator {
  private agentRuntime: MissionAgentRuntime | null = null;
  private readonly persistence = new MissionPersistence();
  private executor: MissionExecutor | null = null;
  private phaseRecovery: MissionPhaseRecovery | null = null;
  private missionRecovery: MissionRecovery | null = null;
  private missionRecoveryEvaluate: ((ctx: any, plan: any, outputs: any) => Promise<any>) | null = null;
  private static active = new Map<string, { orchestrator: MissionOrchestrator; ctx: MissionContext }>();
  static register(missionId: string, orchestrator: MissionOrchestrator, ctx: MissionContext) { this.active.set(missionId, { orchestrator, ctx }); }
  static unregister(missionId: string) { this.active.delete(missionId); }
  static getActive(missionId: string) { return this.active.get(missionId); }
  private lastPlannerProgress: { key: string; at: number } | null = null;
  private currentPlan: Plan | null = null;
  private completedTaskSummaries: CompletedTaskSummary[] = [];

  async run(ctx: MissionContext): Promise<{ plan: Plan; outputs: any; compensations: Array<{ phaseId: string; action: string }> }> {
    const state: MissionRunState = createRunState(ctx);
    MissionOrchestrator.register(ctx.missionId, this, ctx);
    try {
      await this.planMission(ctx, state);
      if (state.directResponse) {
        return await broadcastDirectResponse(ctx, state);
      }

      this.initializeHelpers(ctx, state);

      for (let phaseIndex = 0; phaseIndex < state.plan!.phases.length; phaseIndex++) {
        const outcome = await this.executor!.executePhase(ctx, state, phaseIndex);
        if (outcome.kind === 'rejected') {
          return {
            plan: state.plan!,
            outputs: { ...state.outputs, status: 'rejected_at_phase', phaseId: outcome.phaseId, reason: outcome.reason },
            compensations: state.compensations,
          };
        }
        if (outcome.kind === 'incomplete') break;
      }

      await ctx.controlCheckpoint?.();
      const completion = await this.recoverMission(ctx, state);
      await applyCompletionOutcome({ agentRuntime: this.agentRuntime! }, ctx, state, completion);

      MissionOrchestrator.unregister(ctx.missionId);
      return { plan: state.plan!, outputs: state.outputs, compensations: state.compensations };
    } catch (error) {
      if (error instanceof MissionUserInterruptionError) return error.result;
      if (state.plan && state.pendingInteraction) {
        logger.error(
          { missionId: ctx.missionId, taskId: state.pendingInteraction.taskId },
          'Mission stopped with a persisted pending user interaction',
        );
      }
      throw error;
    } finally {
      MissionOrchestrator.unregister(ctx.missionId);
    }
  }

  private initializeHelpers(ctx: MissionContext, state: MissionRunState): void {
    if (!this.agentRuntime) {
      this.agentRuntime = new MissionAgentRuntime({
        missionId: ctx.missionId,
        tenantId: ctx.tenantId || 'tenant-1',
        metadata: ctx.metadata,
        agentRuntimeUrl: ctx.agentRuntimeUrl,
        broadcast: ctx.broadcastAll,
      });
    }
    const helpers = initializeHelpersImpl({
      agentRuntime: this.agentRuntime,
      persistence: this.persistence,
      ctx,
      state,
      setCurrentPlan: (plan) => { this.currentPlan = plan; state.plan = plan; },
      getPhaseRecovery: () => this.phaseRecovery,
      completedTaskSummaries: this.completedTaskSummaries,
      onCompletedTaskSummariesChanged: (summaries) => { this.completedTaskSummaries = summaries; },
      evaluateMissionCompletion: (evaluateCtx, plan, outputs) => this.evaluateMissionCompletion(evaluateCtx, plan, outputs),
    });
    this.executor = helpers.executor;
    this.phaseRecovery = helpers.phaseRecovery;
    this.missionRecovery = helpers.missionRecovery;
    this.missionRecoveryEvaluate = helpers.missionRecoveryEvaluate;
  }

  private async planMission(ctx: MissionContext, state: MissionRunState): Promise<void> {
    await planMissionImpl({
      persistence: this.persistence,
      setAgentRuntime: (agentRuntime) => { this.agentRuntime = agentRuntime; },
      setCurrentPlan: (plan) => { this.currentPlan = plan; },
      setCompletedTaskSummaries: (summaries) => { this.completedTaskSummaries = summaries; },
      generatePlan: (planCtx) => this.generatePlan(planCtx),
    }, ctx, state);
  }

  private async generatePlan(ctx: MissionContext): Promise<Plan> {
    return generatePlanImpl({
      agentRuntime: this.agentRuntime,
      reportPlannerProgress: (progressCtx, progress) => this.reportPlannerProgress(progressCtx, progress),
    }, ctx);
  }

  private async reportPlannerProgress(ctx: MissionContext, progress: PlannerProgress): Promise<void> {
    await reportPlannerProgressImpl({
      getLastPlannerProgress: () => this.lastPlannerProgress,
      setLastPlannerProgress: (last) => { this.lastPlannerProgress = last; },
    }, ctx, progress);
  }

  private recoveryDelegationHost(): RecoveryDelegationHost {
    return {
      getAgentRuntime: () => this.agentRuntime,
      setAgentRuntime: (agentRuntime) => { this.agentRuntime = agentRuntime; },
      persistence: this.persistence,
      getMissionRecovery: () => this.missionRecovery,
      getMissionRecoveryEvaluate: () => this.missionRecoveryEvaluate,
      initializeHelpers: (ctx, state) => this.initializeHelpers(ctx, state),
    };
  }

  async recoverMission(ctx: MissionContext, state: MissionRunState): Promise<MissionRecoveryOutcome> {
    return recoverMissionVia(this.recoveryDelegationHost(), ctx, state);
  }

  async evaluateMissionCompletion(
    ctx: EvaluateMissionCompletionCtx,
    plan: Plan,
    outputs: EvaluateMissionCompletionOutputs,
  ): Promise<EvaluateMissionCompletionResult> {
    return evaluateMissionCompletionVia(this.recoveryDelegationHost(), ctx, plan, outputs);
  }

  async handleUserMessage(ctx: MissionContext, content: string): Promise<{ acknowledgement: string; response: string }> {
    return handleUserMessageImpl({
      getAgentRuntime: () => this.agentRuntime,
      setAgentRuntime: (agentRuntime) => { this.agentRuntime = agentRuntime; },
      currentPlan: this.currentPlan,
      completedTaskSummaries: this.completedTaskSummaries,
    }, ctx, content);
  }
}
