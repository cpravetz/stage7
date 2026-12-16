import {
  logger,
  Plan,
  PlanSchema,
  httpRequest as sharedHttpRequest,
  interServiceTimeoutMs as sharedInterServiceTimeoutMs,
} from '@stage7/shared';
import { MissionActivityCheckpoint, MissionPendingInteraction, WorkflowInput } from '../../types/workflow';
import { getMissionResumeProgress } from '../../recovery/missionProgress';
import { MissionPersistence } from './MissionPersistence';
import { RecoveryLeaseManager } from './RecoveryLeaseManager';
import { MissionEventBroadcaster, MissionStarter } from './MissionStarter';

export interface MissionRecoveryClientDeps {
  missionPersistence: MissionPersistence;
  recoveryLeaseManager: RecoveryLeaseManager;
  missionStarter: MissionStarter;
  eventBroadcaster: MissionEventBroadcaster;
  httpRequest?: typeof sharedHttpRequest;
  interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs;
  hasDirectMissionRun?: (missionId: string) => boolean;
}

export class MissionRecoveryClient {
  private readonly missionPersistence: MissionPersistence;
  private readonly recoveryLeaseManager: RecoveryLeaseManager;
  private readonly missionStarter: MissionStarter;
  private readonly eventBroadcaster: MissionEventBroadcaster;
  private readonly httpRequest: typeof sharedHttpRequest;
  private readonly interServiceTimeoutMs: typeof sharedInterServiceTimeoutMs;
  private readonly hasDirectMissionRunDep?: (missionId: string) => boolean;

  constructor(deps: MissionRecoveryClientDeps);
  constructor(
    missionPersistence: MissionPersistence,
    recoveryLeaseManager: RecoveryLeaseManager,
    missionStarter: MissionStarter,
    eventBroadcaster: MissionEventBroadcaster,
    httpRequest?: typeof sharedHttpRequest,
    interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs,
    hasDirectMissionRun?: (missionId: string) => boolean,
  );
  constructor(
    missionPersistenceOrDeps: MissionPersistence | MissionRecoveryClientDeps,
    recoveryLeaseManager?: RecoveryLeaseManager,
    missionStarter?: MissionStarter,
    eventBroadcaster?: MissionEventBroadcaster,
    httpRequestArg?: typeof sharedHttpRequest,
    interServiceTimeoutMsArg?: typeof sharedInterServiceTimeoutMs,
    hasDirectMissionRunArg?: (missionId: string) => boolean,
  ) {
    const deps: MissionRecoveryClientDeps = (
      missionPersistenceOrDeps
      && typeof missionPersistenceOrDeps === 'object'
      && 'missionPersistence' in missionPersistenceOrDeps
    )
      ? missionPersistenceOrDeps as MissionRecoveryClientDeps
      : {
          missionPersistence: missionPersistenceOrDeps as MissionPersistence,
          recoveryLeaseManager: recoveryLeaseManager as RecoveryLeaseManager,
          missionStarter: missionStarter as MissionStarter,
          eventBroadcaster: eventBroadcaster as MissionEventBroadcaster,
          httpRequest: httpRequestArg,
          interServiceTimeoutMs: interServiceTimeoutMsArg,
          hasDirectMissionRun: hasDirectMissionRunArg,
        };
    this.missionPersistence = deps.missionPersistence;
    this.recoveryLeaseManager = deps.recoveryLeaseManager;
    this.missionStarter = deps.missionStarter;
    this.eventBroadcaster = deps.eventBroadcaster;
    this.httpRequest = deps.httpRequest ?? sharedHttpRequest;
    this.interServiceTimeoutMs = deps.interServiceTimeoutMs ?? sharedInterServiceTimeoutMs;
    this.hasDirectMissionRunDep = deps.hasDirectMissionRun;
  }

  private isDirectMissionRun(missionId: string): boolean {
    if (this.hasDirectMissionRunDep) return this.hasDirectMissionRunDep(missionId);
    if (!this.missionStarter) return false;
    const starter = this.missionStarter as MissionStarter & {
      hasDirectMissionRun?: (missionId: string) => boolean;
    };
    return typeof starter.hasDirectMissionRun === 'function'
      ? starter.hasDirectMissionRun(missionId)
      : false;
  }

  async recoverInFlightMissions(): Promise<number> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      throw new Error('Cannot recover in-flight missions: ARTIFACTS_URL is not configured');
    }

    const response = await this.fetchArtifactsWithRetry(`${persistenceUrl}/api/artifacts/missions`);
    if (!response.ok) {
      throw new Error(`Cannot list persisted missions for recovery (${response.status})`);
    }
    const result = await response.json() as { missions?: unknown };
    if (!Array.isArray(result.missions)) {
      throw new Error('Artifacts returned an invalid mission list during recovery');
    }

    let recovered = 0;
    for (const value of result.missions) {
      if (!value || typeof value !== 'object') continue;
      const mission = value as { missionId?: unknown; status?: unknown; input?: unknown };
      if (mission.status !== 'running') continue;
      if (typeof mission.missionId === 'string' && this.isDirectMissionRun(mission.missionId)) continue;
      const controlState = (mission as { controlState?: unknown }).controlState;
      if (
        (controlState === 'pause_requested' || controlState === 'terminate_requested')
        && typeof mission.missionId === 'string'
      ) {
        let leaseClaimed = false;
        try {
          leaseClaimed = await this.recoveryLeaseManager.claimDirectRecoveryLease(mission.missionId) === true;
          if (!leaseClaimed) {
            logger.info(
              { missionId: mission.missionId },
              'Skipping mission control recovery; another process owns the mission lease',
            );
            continue;
          }
          const terminating = controlState === 'terminate_requested';
          const status = terminating ? 'canceled' : 'paused';
          await this.missionPersistence.updatePersistedMissionControl(
            mission.missionId,
            status,
            terminating ? 'terminated' : 'paused',
          );
          await this.eventBroadcaster.broadcastMissionUpdate({
            type: terminating ? 'mission_canceled' : 'mission_paused',
            missionId: mission.missionId,
            workflowId: `mission-${mission.missionId}`,
            status,
            timestamp: Date.now(),
          });
          if (terminating && await this.isMissionPendingDeletion(mission.missionId)) {
            // The mission was deleted by the user before the process restarted.
            // It is finalized now, so its artifacts and live feed events go too.
            await this.deleteMissionArtifacts(mission.missionId);
          }
          recovered++;
        } catch (error) {
          logger.error({
            missionId: mission.missionId,
            error: error instanceof Error ? error.message : String(error),
          }, 'Could not recover mission control state');
        } finally {
          if (leaseClaimed) await this.recoveryLeaseManager.releaseDirectRecoveryLease(mission.missionId);
        }
        continue;
      }
      if (controlState === 'paused') {
        continue;
      }

      try {
        const input = mission.input as WorkflowInput | undefined;
        if (
          !input
          || typeof input !== 'object'
          || typeof input.missionId !== 'string'
          || input.missionId !== mission.missionId
          || typeof input.prompt !== 'string'
        ) {
          throw new Error('Persisted mission does not contain a valid workflow input');
        }

        const checkpoint = await this.loadPersistedCheckpoint(input.missionId);
        const claimed = await this.recoveryLeaseManager.claimDirectRecoveryLease(input.missionId);
        if (!claimed) {
          logger.info({ missionId: input.missionId }, 'Skipping mission recovery; another process owns its lease');
          continue;
        }

        const persistedOutput = (mission as { output?: unknown }).output as
          | { outputs?: { phases?: Array<{ status?: string }> } }
          | undefined;
        const phases = persistedOutput?.outputs?.phases;
        if (phases && phases.length > 0 && phases.every((p) => p.status === 'completed')) {
          logger.info({ missionId: input.missionId }, 'Skipping mission recovery; all phases already completed');
          continue;
        }

        await this.missionStarter.startMission(input, checkpoint, claimed);
        recovered++;
      } catch (error) {
        logger.error({
          missionId: mission.missionId,
          error: error instanceof Error ? error.message : String(error),
        }, 'Could not recover persisted in-flight mission');
      }
    }

    logger.info({ recovered }, 'In-flight mission recovery scan completed');
    return recovered;
  }

  async loadRetryCheckpoint(input: WorkflowInput): Promise<MissionActivityCheckpoint> {
    const plan = await this.loadPersistedPlan(input.missionId);
    if (!plan) {
      // The mission failed before a plan was ever persisted, so there is no
      // completed work to resume and no side effect to replay. The mission
      // restarts from its original prompt and plans again. Failing here would
      // leave every planning-stage failure permanently unretryable.
      logger.warn({ missionId: input.missionId }, 'No persisted plan for mission retry; restarting from the original prompt');
      return {
        version: 1,
        completedTasks: [],
        completedPhases: [],
      };
    }
    return {
      version: 1,
      plan,
      completedTasks: input.completedTasks || [],
      completedPhases: input.completedPhases || [],
    };
  }

  async loadPersistedCheckpoint(
    missionId: string,
    pendingInteraction?: MissionPendingInteraction,
  ): Promise<MissionActivityCheckpoint | undefined> {
    const plan = await this.loadPersistedPlan(missionId);
    if (!plan) return undefined;
    return {
      ...getMissionResumeProgress(plan).checkpoint,
      ...(pendingInteraction ? { pendingInteraction } : {}),
    };
  }

  async loadPersistedPlan(missionId: string): Promise<Plan | undefined> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      throw new Error('ARTIFACTS_URL is not configured');
    }
    const response = await this.fetchArtifactsWithRetry(
      `${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}/plan`,
    );
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(`Could not load persisted plan for mission ${missionId} (${response.status})`);
    }
    return PlanSchema.parse(await response.json());
  }

  async fetchArtifactsWithRetry(
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<Response> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const response = await this.httpRequest(url, { ...init, timeoutMs: this.interServiceTimeoutMs() });
        if (response.status < 500 || attempt === 4) return response;
        lastError = new Error(`Artifacts returned HTTP ${response.status}`);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === 4) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
    }
    throw new Error(`Artifacts request failed after retries: ${lastError?.message || url}`);
  }

  /**
   * Removes the persisted artifacts of a mission, including the live feed
   * events stored for it.
   */
  private async deleteMissionArtifacts(missionId: string): Promise<void> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) return;
    try {
      const response = await this.httpRequest(`${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}`, {
        method: 'DELETE',
        timeoutMs: this.interServiceTimeoutMs(),
      });
      if (!response.ok && response.status !== 404) {
        const details = (await response.text()).slice(0, 500);
        logger.warn({ missionId, status: response.status, details }, 'Failed to delete mission artifacts');
      }
    } catch (err) {
      logger.warn({ err: (err as Error).message, missionId }, 'Failed to delete mission artifacts');
    }
  }

  /**
   * True when the user deleted this mission while it was still running. The
   * runner applies the deletion once it has written its final state.
   */
  private async isMissionPendingDeletion(missionId: string): Promise<boolean> {
    try {
      const record = await this.missionPersistence.getPersistedMissionControlRecord(missionId);
      return record?.pendingDeletion === true;
    } catch (err) {
      logger.warn({ err: (err as Error).message, missionId }, 'Failed to read mission deletion flag');
      return false;
    }
  }
}
