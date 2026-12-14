import { MissionRecoveryDeps } from './helpers';
import { recoverMissionImpl } from './recovery';
import { evaluateMissionCompletionImpl } from './completion';

export { MissionRecoveryDeps } from './helpers';
export * from './helpers';

export class MissionRecovery {
  readonly agentRuntime: any;
  readonly persistence: any;
  readonly executor: any;
  readonly ctx: any;
  readonly state: any;
  plan: any;
  readonly setCurrentPlan: (plan: any) => void;
  readonly completedTaskSummaries: any[];
  readonly broadcast: any;
  readonly controlCheckpoint: any;
  readonly heartbeat: any;

  constructor(deps: MissionRecoveryDeps) {
    this.agentRuntime = deps.agentRuntime;
    this.persistence = deps.persistence;
    this.executor = deps.executor;
    this.ctx = deps.ctx;
    this.state = deps.state;
    this.plan = deps.plan;
    this.setCurrentPlan = deps.currentPlan;
    this.completedTaskSummaries = deps.completedTaskSummaries;
    this.broadcast = deps.broadcast;
    this.controlCheckpoint = deps.controlCheckpoint;
    this.heartbeat = deps.heartbeat;
  }

  async recoverMission(ctx: any, state: any): Promise<any> {
    return recoverMissionImpl(this, ctx, state);
  }

  async evaluateMissionCompletion(ctx: any, plan: any, outputs: any): Promise<any> {
    return evaluateMissionCompletionImpl(this, ctx, plan, outputs);
  }
}
