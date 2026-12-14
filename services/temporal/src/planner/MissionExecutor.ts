import { AgentExecutionPolicy, Phase, Task } from '@stage7/shared';
import { MissionAgentRuntime } from '../agent/MissionAgentRuntime';
import { CompletedTaskSummary, MissionTaskCheckpoint } from '../types/workflow';
import { MissionPersistence } from './MissionPersistence';
import type { MissionRunState } from './MissionPersistence';
import type { MissionContext } from './MissionOrchestrator';
import { executePhaseImpl } from './mission-executor/phaseExecution';
import { executeTaskActivityImpl } from './mission-executor/taskActivity';
import { runPendingTasksImpl } from './mission-executor/pendingTasks';

export {
  MissionUserInterruptionError,
  agentIdentityForRole,
  findUncertainAction,
  missionPromptWithMessages,
} from './mission-executor/helpers';

/** Dependencies for {@link MissionExecutor}: the agent runtime, persistence,
 * and the per-run MissionContext callbacks/state. `broadcast`,
 * `controlCheckpoint`, `heartbeat`, and `executionPolicy` fall back to the
 * corresponding MissionContext values when not supplied here.
 * `recoverPhase` is the phase-review recovery loop owned by
 * MissionOrchestrator (it remains there); `executePhase` delegates to it.
 * `onCompletedTaskSummariesChanged` lets the orchestrator mirror the run's
 * completed-task summaries for handleUserMessage. */
export interface MissionExecutorDeps {
  agentRuntime: MissionAgentRuntime;
  persistence: MissionPersistence;
  ctx: MissionContext;
  broadcast?: MissionContext['broadcast'];
  controlCheckpoint?: MissionContext['controlCheckpoint'];
  heartbeat?: MissionContext['heartbeat'];
  executionPolicy?: AgentExecutionPolicy;
  recoverPhase?: (
    ctx: MissionContext,
    state: MissionRunState,
    phaseRun: { phase: Phase },
    phaseOutput: any,
    completedInPhase: Set<string>,
    taskRerunGuidance: Map<string, string>,
  ) => Promise<boolean>;
  onCompletedTaskSummariesChanged?: (summaries: CompletedTaskSummary[]) => void;
}

export class MissionExecutor {
  readonly agentRuntime: MissionAgentRuntime;
  readonly persistence: MissionPersistence;
  readonly ctx: MissionContext;
  readonly broadcast: MissionContext['broadcast'];
  readonly controlCheckpoint: MissionContext['controlCheckpoint'];
  readonly heartbeat: MissionContext['heartbeat'];
  readonly executionPolicy: AgentExecutionPolicy | undefined;
  readonly recoverPhaseFn: MissionExecutorDeps['recoverPhase'];
  readonly onCompletedTaskSummariesChanged: MissionExecutorDeps['onCompletedTaskSummariesChanged'];

  constructor(deps: MissionExecutorDeps) {
    this.agentRuntime = deps.agentRuntime;
    this.persistence = deps.persistence;
    this.ctx = deps.ctx;
    this.broadcast = deps.broadcast ?? deps.ctx.broadcast;
    this.controlCheckpoint = deps.controlCheckpoint ?? deps.ctx.controlCheckpoint;
    this.heartbeat = deps.heartbeat ?? deps.ctx.heartbeat;
    this.executionPolicy = deps.executionPolicy ?? deps.ctx.executionPolicy;
    this.recoverPhaseFn = deps.recoverPhase;
    this.onCompletedTaskSummariesChanged = deps.onCompletedTaskSummariesChanged;
  }

  syncCompletedTaskSummaries(state: MissionRunState): void {
    this.onCompletedTaskSummariesChanged?.([...state.completedTaskSummaries.values()]);
  }

  /**
   * Executes one phase of the adopted plan (the body of the former phase
   * loop): replays checkpointed tasks, runs pending tasks, applies
   * phase-review recovery rounds, and resolves phase approval. Returns the
   * state-machine transition for the driver loop.
   */
  async executePhase(
    ctx: MissionContext,
    state: MissionRunState,
    phaseIndex: number,
  ): Promise<{ kind: 'completed' } | { kind: 'incomplete' } | { kind: 'rejected'; phaseId: string; reason?: string }> {
    return executePhaseImpl(this, ctx, state, phaseIndex);
  }

  /**
   * Executes a single mission task (the former executeTask closure): runs the
   * agent, handles interruption/continuation and failure bookkeeping, and
   * records results into the phase output and checkpoint state. Throws
   * MissionUserInterruptionError when the task pauses for the user.
   */
  async executeTaskActivity(
    ctx: MissionContext,
    state: MissionRunState,
    phase: Phase,
    phaseOutput: any,
    completedInPhase: Set<string>,
    taskRerunGuidance: Map<string, string>,
    task: Task,
    savedTask: MissionTaskCheckpoint | undefined,
  ): Promise<void> {
    return executeTaskActivityImpl(this, ctx, state, phase, phaseOutput, completedInPhase, taskRerunGuidance, task, savedTask);
  }

  /**
   * Runs a phase's pending tasks to completion (the former executePendingTasks
   * closure): selects dependency-ready tasks (via the Mission Director when
   * several are ready), reopens dependencies that finished without producing
   * their declared artifacts, and marks unrunnable tasks failed.
   */
  async runPendingTasks(
    ctx: MissionContext,
    state: MissionRunState,
    phase: Phase,
    phaseOutput: any,
    completedInPhase: Set<string>,
    taskRerunGuidance: Map<string, string>,
  ): Promise<void> {
    return runPendingTasksImpl(this, ctx, state, phase, phaseOutput, completedInPhase, taskRerunGuidance);
  }
}
