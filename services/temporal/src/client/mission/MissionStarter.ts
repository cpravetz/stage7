import { runMissionDirect } from '../../activities/missionActivity';
import {
  Plan,
  httpRequest as sharedHttpRequest,
  interServiceTimeoutMs as sharedInterServiceTimeoutMs,
  llmCallTimeoutMs as sharedLlmCallTimeoutMs,
  getBrainUrl as sharedGetBrainUrl,
} from '@stage7/shared';
import { MissionActivityCheckpoint, WorkflowInput, WorkflowResult } from '../../types/workflow';
import { TemporalClient } from '../TemporalClient';
import { MissionOrchestrator } from '../../planner/MissionOrchestrator';
import { MissionPersistence } from './MissionPersistence';
import { RecoveryLeaseManager } from './RecoveryLeaseManager';
import type { MissionEventBroadcaster } from './mission-starter/mission-event-broadcaster';
import type { MissionStarterDeps } from './mission-starter/deps';
import { clearDirectMissionRun, hasDirectMissionRun } from './mission-starter/direct-run-tracker';
import { startMissionDirect as startMissionDirectPhase } from './mission-starter/direct-run';
import { startMission as startMissionPhase } from './mission-starter/start-mission';
import {
  deleteMissionArtifacts,
  isMissionPendingDeletion,
  persistFinalState,
  persistRunningState,
  recordRecoverableStop,
} from './mission-starter/persistence';
import {
  fetchArtifactsWithRetry,
  loadPersistedPlan,
  loadRetryCheckpoint,
} from './mission-starter/checkpoint-loader';
import { startDurableMissionWorkflow } from './mission-starter/durable-workflow';

export type { MissionEventBroadcaster } from './mission-starter/mission-event-broadcaster';
export { missionStatus } from './mission-starter/mission-status';

export class MissionStarter {
  private readonly directMissionRuns = new Set<string>();
  private readonly missionStartedEmitted = new Set<string>();
  private readonly directMissionRunner: typeof runMissionDirect = runMissionDirect;
  private directLeaseClaimed = false;

  constructor(
    private readonly temporal: TemporalClient,
    private readonly missionPersistence: MissionPersistence,
    private readonly recoveryLeaseManager: RecoveryLeaseManager,
    private readonly eventBroadcaster: MissionEventBroadcaster,
    private readonly httpRequest: typeof sharedHttpRequest,
    private readonly interServiceTimeoutMs: typeof sharedInterServiceTimeoutMs,
    private readonly llmCallTimeoutMs: typeof sharedLlmCallTimeoutMs,
    private readonly getBrainUrl: typeof sharedGetBrainUrl,
    private readonly missionOrchestrator?: MissionOrchestrator,
  ) {}

  private createDeps(): MissionStarterDeps {
    return {
      temporal: this.temporal,
      missionPersistence: this.missionPersistence,
      recoveryLeaseManager: this.recoveryLeaseManager,
      eventBroadcaster: this.eventBroadcaster,
      httpRequest: this.httpRequest,
      interServiceTimeoutMs: this.interServiceTimeoutMs,
      llmCallTimeoutMs: this.llmCallTimeoutMs,
      getBrainUrl: this.getBrainUrl,
      missionOrchestrator: this.missionOrchestrator,
      directMissionRuns: this.directMissionRuns,
      missionStartedEmitted: this.missionStartedEmitted,
      directMissionRunner: this.directMissionRunner,
      isDirectLeaseClaimed: () => this.directLeaseClaimed,
      setDirectLeaseClaimed: (claimed) => {
        this.directLeaseClaimed = claimed;
      },
    };
  }

  hasDirectMissionRun(missionId: string): boolean {
    return hasDirectMissionRun(this.directMissionRuns, missionId);
  }

  clearDirectMissionRun(missionId: string): void {
    clearDirectMissionRun(this.directMissionRuns, missionId);
  }

  private async persistRunningState(input: WorkflowInput): Promise<void> {
    return persistRunningState(this.createDeps(), input);
  }

  private async persistFinalState(
    input: WorkflowInput,
    result: WorkflowResult,
    startTime: number,
  ): Promise<void> {
    return persistFinalState(this.createDeps(), input, result, startTime);
  }

  async startMission(
    input: WorkflowInput,
    checkpoint?: MissionActivityCheckpoint,
    recoveryLeaseClaimed?: boolean,
    isResume?: boolean,
  ): Promise<string> {
    return startMissionPhase(
      this.createDeps(),
      input,
      checkpoint,
      recoveryLeaseClaimed,
      isResume,
      (directInput, directCheckpoint) => this.startMissionDirect(directInput, directCheckpoint),
    );
  }

  async startMissionDirect(input: WorkflowInput, checkpoint?: MissionActivityCheckpoint): Promise<string> {
    return startMissionDirectPhase(this.createDeps(), input, checkpoint);
  }

  /**
   * Persists a stop that is NOT a mission failure: the mission stays resumable (status
   * `incomplete`) so it can continue from its saved progress once the transient cause is
   * gone. Used for every failure except LLM exhaustion.
   */
  private async recordRecoverableStop(
    input: WorkflowInput,
    workflowId: string,
    error: string,
    startTime: number,
  ): Promise<void> {
    return recordRecoverableStop(this.createDeps(), input, workflowId, error, startTime);
  }

  private async isMissionPendingDeletion(missionId: string): Promise<boolean> {
    return isMissionPendingDeletion(this.createDeps(), missionId);
  }

  private async deleteMissionArtifacts(missionId: string): Promise<void> {
    return deleteMissionArtifacts(this.createDeps(), missionId);
  }

  private async loadRetryCheckpoint(input: WorkflowInput): Promise<MissionActivityCheckpoint> {
    return loadRetryCheckpoint(this.createDeps(), input);
  }

  private async loadPersistedPlan(missionId: string): Promise<Plan | undefined> {
    return loadPersistedPlan(this.createDeps(), missionId);
  }

  private async fetchArtifactsWithRetry(
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<Response> {
    return fetchArtifactsWithRetry(this.createDeps(), url, init);
  }

  private async startDurableMissionWorkflow(workflowId: string, input: WorkflowInput): Promise<boolean> {
    return startDurableMissionWorkflow(this.createDeps(), workflowId, input);
  }
}
