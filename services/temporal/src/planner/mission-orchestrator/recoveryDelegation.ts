import { MissionArtifact } from '@stage7/shared';
import { MissionAgentRuntime } from '../../agent/MissionAgentRuntime';
import type { MissionPersistence, MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import { MissionRecovery } from '../MissionRecovery';
import type { MissionRecoveryOutcome } from './runFinalization';

export type { MissionRecoveryOutcome } from './runFinalization';

export type EvaluateMissionCompletionCtx = Pick<
  MissionContext,
  'missionId' | 'prompt' | 'tenantId' | 'metadata' | 'agentRuntimeUrl' | 'userMessages'
>;

export interface EvaluateMissionCompletionOutputs {
  phases?: Array<{
    phaseId?: string;
    status?: string;
    tasks?: Array<{
      taskId?: string;
      status?: string;
      artifacts?: MissionArtifact[];
      output?: string;
    }>;
  }>;
}

export interface EvaluateMissionCompletionResult {
  satisfied: boolean;
  gaps: string[];
  verificationFailed?: boolean;
}

export interface RecoveryDelegationHost {
  getAgentRuntime: () => MissionAgentRuntime | null;
  setAgentRuntime: (agentRuntime: MissionAgentRuntime) => void;
  persistence: MissionPersistence;
  getMissionRecovery: () => MissionRecovery | null;
  getMissionRecoveryEvaluate: () => ((ctx: any, plan: any, outputs: any) => Promise<any>) | null;
  initializeHelpers: (ctx: MissionContext, state: MissionRunState) => void;
}

function createFallbackAgentRuntime(host: RecoveryDelegationHost, ctx: EvaluateMissionCompletionCtx): MissionAgentRuntime {
  const existing = host.getAgentRuntime();
  if (existing) return existing;
  const agentRuntime = new MissionAgentRuntime({
    missionId: ctx.missionId,
    tenantId: ctx.tenantId || 'tenant-1',
    metadata: ctx.metadata,
    agentRuntimeUrl: ctx.agentRuntimeUrl,
    broadcast: (ctx as any).broadcastAll ?? (ctx as any).broadcast,
  });
  host.setAgentRuntime(agentRuntime);
  return agentRuntime;
}

/**
 * Delegation body for MissionOrchestrator.evaluateMissionCompletion. When a
 * run's MissionRecovery exists, its bound prototype method (captured before
 * the orchestrator callback was installed) does the work, so this never
 * recurses through the instance method — and a spy installed on the
 * orchestrator instance still intercepts, because the recovery loop calls
 * the instance method, which lands here only when unspied. On a fresh
 * orchestrator (direct calls in tests) a throwaway MissionRecovery over a
 * fallback runtime created from ctx is used, mirroring the former fallback.
 */
export async function evaluateMissionCompletionVia(
  host: RecoveryDelegationHost,
  ctx: EvaluateMissionCompletionCtx,
  plan: any,
  outputs: EvaluateMissionCompletionOutputs,
): Promise<EvaluateMissionCompletionResult> {
  const boundEvaluate = host.getMissionRecoveryEvaluate();
  if (boundEvaluate) {
    return boundEvaluate(ctx, plan, outputs);
  }
  const existingRecovery = host.getMissionRecovery();
  if (existingRecovery) {
    return MissionRecovery.prototype.evaluateMissionCompletion.call(existingRecovery, ctx, plan, outputs);
  }
  const agentRuntime = createFallbackAgentRuntime(host, ctx);
  const temporaryRecovery = new MissionRecovery({
    agentRuntime,
    persistence: host.persistence,
    executor: null as any,
    ctx: ctx as any,
    state: {} as any,
    plan,
    currentPlan: () => {},
    completedTaskSummaries: [],
    broadcast: (ctx as any).broadcast ?? (async () => {}),
    controlCheckpoint: (ctx as any).controlCheckpoint,
    heartbeat: (ctx as any).heartbeat,
  } as any);
  return MissionRecovery.prototype.evaluateMissionCompletion.call(temporaryRecovery, ctx, plan, outputs);
}

/**
 * Delegation body for MissionOrchestrator.recoverMission. The per-run
 * MissionRecovery created by initializeHelpers does the work; on a fresh
 * orchestrator the helpers are initialized first (creating a fallback
 * runtime from ctx when needed).
 */
export async function recoverMissionVia(
  host: RecoveryDelegationHost,
  ctx: MissionContext,
  state: MissionRunState,
): Promise<MissionRecoveryOutcome> {
  let missionRecovery = host.getMissionRecovery();
  if (!missionRecovery) {
    host.initializeHelpers(ctx, state);
    missionRecovery = host.getMissionRecovery()!;
  }
  return missionRecovery.recoverMission(ctx, state);
}
