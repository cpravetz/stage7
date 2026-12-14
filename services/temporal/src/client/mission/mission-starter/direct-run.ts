import { logger } from '@stage7/shared';
import { MissionActivityCheckpoint, WorkflowInput, WorkflowResult } from '../../../types/workflow';
import { MissionStarterDeps } from './deps';
import { handleDirectCompletion } from './direct-completion';
import { handleDirectFailure } from './direct-failure';
import { missionStatus } from './mission-status';

export async function startMissionDirect(
  deps: MissionStarterDeps,
  input: WorkflowInput,
  checkpoint?: MissionActivityCheckpoint,
): Promise<string> {
  const missionId = input.missionId;
  const workflowId = `mission-${missionId}`;
  const existingRecord = await deps.missionPersistence.getPersistedMissionControlRecord(missionId).catch(() => null);
  const startTime = (existingRecord as any)?.startedAt ?? input.startedAt ?? Date.now();

  // Resume from the persisted Artifacts checkpoint and execute in this service.
  const controlCheckpoint = () => deps.missionPersistence.awaitDirectMissionControl(missionId);
  deps.directMissionRunner(input, checkpoint, controlCheckpoint)
    .then((output) => ({
      missionId: input.missionId,
      status: missionStatus(output),
      output,
      startedAt: startTime,
      completedAt: Date.now(),
    } satisfies WorkflowResult))
    .then(async (result) => {
      await handleDirectCompletion(deps, input, result, startTime, workflowId, controlCheckpoint);
    })
    .catch(async (err: unknown) => {
      await handleDirectFailure(deps, input, workflowId, err, startTime);
    })
    .catch((finalizationError: unknown) => {
      logger.error({
        missionId: input.missionId,
        error: finalizationError instanceof Error ? finalizationError.message : String(finalizationError),
      }, 'Could not persist a terminal mission state');
    })
    .finally(async () => {
      deps.recoveryLeaseManager.stopRecoveryLeaseRenewal(missionId);
      if (deps.isDirectLeaseClaimed()) {
        deps.setDirectLeaseClaimed(false);
        await deps.recoveryLeaseManager.releaseDirectRecoveryLease(missionId);
      }
      deps.directMissionRuns.delete(missionId);
    });
  return workflowId;
}
