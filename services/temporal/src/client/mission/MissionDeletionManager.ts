import {
  logger,
  httpRequest as sharedHttpRequest,
  interServiceTimeoutMs as sharedInterServiceTimeoutMs,
} from '@stage7/shared';
import { MissionPersistence } from './MissionPersistence';
import { MissionResumer } from './MissionResumer';

export function missionIdFromWorkflowId(workflowId: string): string {
  return workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;
}

export interface MissionDeletionManagerDeps {
  missionPersistence: MissionPersistence;
  missionResumer: MissionResumer;
  httpRequest?: typeof sharedHttpRequest;
  interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs;
}

export class MissionDeletionManager {
  private readonly missionPersistence: MissionPersistence;
  private readonly missionResumer: MissionResumer;
  private readonly httpRequest: typeof sharedHttpRequest;
  private readonly interServiceTimeoutMs: typeof sharedInterServiceTimeoutMs;

  constructor(deps: MissionDeletionManagerDeps);
  constructor(
    missionPersistence: MissionPersistence,
    missionResumer: MissionResumer,
    httpRequest?: typeof sharedHttpRequest,
    interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs,
  );
  constructor(
    missionPersistenceOrDeps: MissionPersistence | MissionDeletionManagerDeps,
    missionResumer?: MissionResumer,
    httpRequestArg?: typeof sharedHttpRequest,
    interServiceTimeoutMsArg?: typeof sharedInterServiceTimeoutMs,
  ) {
    const deps: MissionDeletionManagerDeps = (
      missionPersistenceOrDeps
      && typeof missionPersistenceOrDeps === 'object'
      && 'missionPersistence' in missionPersistenceOrDeps
    )
      ? missionPersistenceOrDeps as MissionDeletionManagerDeps
      : {
          missionPersistence: missionPersistenceOrDeps as MissionPersistence,
          missionResumer: missionResumer as MissionResumer,
          httpRequest: httpRequestArg,
          interServiceTimeoutMs: interServiceTimeoutMsArg,
        };
    this.missionPersistence = deps.missionPersistence;
    this.missionResumer = deps.missionResumer;
    this.httpRequest = deps.httpRequest ?? sharedHttpRequest;
    this.interServiceTimeoutMs = deps.interServiceTimeoutMs ?? sharedInterServiceTimeoutMs;
  }

  /**
   * Deletes a mission and everything persisted for it, including the live feed
   * events recorded in the artifacts service.
   *
   * A mission that is still running owns its own persisted state until it
   * winds down, and the runner writes that state again when it finalizes. The
   * deletion is therefore recorded on the mission and applied by the runner
   * once it is done, so the mission is not resurrected by that final write.
   */
  async deleteMission(workflowId: string): Promise<'deleted' | 'stopping'> {
    const missionId = missionIdFromWorkflowId(workflowId);

    const record = await this.missionPersistence.getPersistedMissionControlRecord(missionId).catch(() => null);
    // Only a mission that is running or paused still has a runner attached to
    // it. Every other status is a mission the runner has already finalized.
    const runnerOwnsMission = !!record && (
      record.status === 'running' || record.status === 'paused'
    );

    const status = await this.missionResumer.terminateMission(workflowId);

    if (runnerOwnsMission) {
      await this.markPersistedMissionForDeletion(missionId);
      return 'stopping';
    }

    await this.deleteMissionArtifacts(missionId);
    return status === 'stopping' ? 'stopping' : 'deleted';
  }

  /**
   * Records that the user deleted a mission that is still winding down.
   */
  async markPersistedMissionForDeletion(missionId: string): Promise<void> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) return;
    try {
      const response = await this.httpRequest(`${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pendingDeletion: true, updatedAt: Date.now() }),
        timeoutMs: this.interServiceTimeoutMs(),
      });
      if (!response.ok) {
        const details = (await response.text()).slice(0, 500);
        logger.warn({ missionId, status: response.status, details }, 'Failed to mark mission for deletion');
      }
    } catch (err) {
      logger.warn({ err: (err as Error).message, missionId }, 'Failed to mark mission for deletion');
    }
  }

  /**
   * Removes the persisted artifacts of a mission, including the live feed
   * events stored for it.
   */
  async deleteMissionArtifacts(missionId: string): Promise<void> {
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
  async isMissionPendingDeletion(missionId: string): Promise<boolean> {
    try {
      const record = await this.missionPersistence.getPersistedMissionControlRecord(missionId);
      return record?.pendingDeletion === true;
    } catch (err) {
      logger.warn({ err: (err as Error).message, missionId }, 'Failed to read mission deletion flag');
      return false;
    }
  }
}
