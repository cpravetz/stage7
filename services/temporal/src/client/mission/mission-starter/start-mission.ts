import { logger } from '@stage7/shared';
import { MissionActivityCheckpoint, WorkflowInput } from '../../../types/workflow';
import { MissionOrchestrator } from '../../../planner/MissionOrchestrator';
import { loadRetryCheckpoint } from './checkpoint-loader';
import { MissionStarterDeps } from './deps';
import { startDurableMissionWorkflow } from './durable-workflow';
import { persistRunningState } from './persistence';

export type StartMissionDirectFn = (
  input: WorkflowInput,
  checkpoint?: MissionActivityCheckpoint,
) => Promise<string>;

export async function startMission(
  deps: MissionStarterDeps,
  input: WorkflowInput,
  checkpoint: MissionActivityCheckpoint | undefined,
  recoveryLeaseClaimed: boolean | undefined,
  isResume: boolean | undefined,
  startMissionDirectFn: StartMissionDirectFn,
): Promise<string> {
  const {
    missionPersistence,
    recoveryLeaseManager,
    eventBroadcaster,
    directMissionRuns,
    missionStartedEmitted,
    setDirectLeaseClaimed,
  } = deps;
  const rawMissionId = (input.missionId || '').replace(/^mission-+/i, '');
  if (rawMissionId !== input.missionId) {
    input.missionId = rawMissionId;
  }
  const missionId = input.missionId;
  const workflowId = `mission-${missionId}`;
  logger.info({ missionId, assistantId: input.assistantId }, 'Starting mission');
  if (input.metadata?.scheduled === true && !isResume) {
    if (await missionPersistence.isPersistedScheduledOccurrence(input)) {
      logger.info({ missionId: input.missionId }, 'Scheduled mission occurrence already exists; not starting a duplicate');
      return workflowId;
    }
  }

  if (directMissionRuns.has(input.missionId) || MissionOrchestrator.getActive(input.missionId)) {
    logger.info({ missionId: input.missionId }, 'Mission already running in this process; not starting a duplicate');
    return workflowId;
  }
  directMissionRuns.add(input.missionId);
  let leaseClaimed = recoveryLeaseClaimed ?? false;

  try {
    const isMissionResume = Boolean(
      input.retryGuidance
      || input.metadata?.retriedFrom
      || input.resumeFromPhaseId
      || input.resumeFromTaskId
      || input.completedPhases?.length
      || input.completedTasks?.length
    );
    if (!checkpoint && isMissionResume) {
      checkpoint = await loadRetryCheckpoint(deps, input);
    }

    if (!recoveryLeaseClaimed) {
      const claimed = await recoveryLeaseManager.claimDirectRecoveryLease(input.missionId);
      if (claimed === false) {
        logger.info({ missionId: input.missionId }, 'Another Temporal process owns the direct mission lease');
        directMissionRuns.delete(input.missionId);
        return workflowId;
      }
      leaseClaimed = claimed === true;
    }
    if (leaseClaimed) recoveryLeaseManager.startRecoveryLeaseRenewal(input.missionId);

    // Claim direct execution before writing running state, so a duplicate launch
    // cannot overwrite the active owner's mission timestamps or history.
    const existingRecord = await missionPersistence.getPersistedMissionControlRecord(input.missionId).catch(() => null);
    const alreadyStarted = existingRecord?.status === 'running';
    const startTime = (existingRecord as any)?.startedAt ?? input.startedAt ?? Date.now();
    if (!input.startedAt) input.startedAt = startTime;
    if (!recoveryLeaseClaimed && !alreadyStarted) await persistRunningState(deps, input);

    // Broadcast the mission-started event to connected WebSocket clients.
    if (!alreadyStarted && !missionStartedEmitted.has(input.missionId)) {
      await eventBroadcaster.broadcastMissionUpdate({
              type: 'mission_started',
              missionId: input.missionId,
              workflowId,
              status: 'running',
              assistantId: input.assistantId,
              timestamp: Date.now(),
      });
      missionStartedEmitted.add(input.missionId);
    }

    // Temporal vs direct execution: start the durable workflow when Temporal
    // can start mission workflows; otherwise execute directly in this service.
    if (await startDurableMissionWorkflow(deps, workflowId, input)) {
      recoveryLeaseManager.stopRecoveryLeaseRenewal(input.missionId);
      if (leaseClaimed) await recoveryLeaseManager.releaseDirectRecoveryLease(input.missionId);
      directMissionRuns.delete(input.missionId);
      return workflowId;
    }

    // Direct execution path.
    setDirectLeaseClaimed(leaseClaimed);
    return await startMissionDirectFn(input, checkpoint);
  } catch (error) {
    recoveryLeaseManager.stopRecoveryLeaseRenewal(input.missionId);
    if (leaseClaimed) await recoveryLeaseManager.releaseDirectRecoveryLease(input.missionId);
    directMissionRuns.delete(input.missionId);
    throw error;
  }
}
