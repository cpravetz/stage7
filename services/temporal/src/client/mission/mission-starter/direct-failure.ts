import { logger } from '@stage7/shared';
import { MissionTerminationRequestedError } from '../../../types/missionControl';
import { WorkflowInput } from '../../../types/workflow';
import { MissionStarterDeps } from './deps';
import { missionFailureEndState } from './mission-status';
import {
  deleteMissionArtifacts,
  isMissionPendingDeletion,
  recordRecoverableStop,
} from './persistence';

export async function handleDirectFailure(
  deps: MissionStarterDeps,
  input: WorkflowInput,
  workflowId: string,
  err: unknown,
  startTime: number,
): Promise<void> {
  const { missionPersistence, eventBroadcaster } = deps;
  if (err instanceof MissionTerminationRequestedError) {
    const error = err.message;
    logger.info({ missionId: input.missionId }, 'Mission stopped after the current step finished safely');
    const pendingDeletion = await isMissionPendingDeletion(deps, input.missionId);
    await missionPersistence.persistMissionState({
      missionId: input.missionId,
      tenantId: input.tenantId || '',
      assistantId: input.assistantId || '',
      status: 'canceled',
      controlState: 'terminated',
      currentStep: 1,
      totalSteps: 1,
      history: [{
        step: 0,
        status: 'canceled' as const,
        startedAt: startTime,
        completedAt: Date.now(),
        error,
      }],
      input,
      error,
      startedAt: startTime,
      completedAt: Date.now(),
      createdAt: startTime,
      updatedAt: Date.now(),
      pendingDeletion,
    });
    await eventBroadcaster.broadcastMissionUpdate({
      type: 'mission_canceled',
      missionId: input.missionId,
      workflowId,
      status: 'canceled',
      error,
      timestamp: Date.now(),
    });
    if (pendingDeletion) {
      // The user deleted this mission while it was running. The final
      // state is written above, so the mission can now be removed
      // together with its live feed events.
      await deleteMissionArtifacts(deps, input.missionId);
    }
    return;
  }
  const error = err instanceof Error ? err.message : String(err);
  if (missionFailureEndState(err, error) === 'recoverable') {
    // A mission is only ever failed when no LLMs remain to process prompts.
    // Service hiccups, timeouts, connectivity loss and malformed agent
    // responses are recoverable: keep the mission resumable so it retries
    // on its own instead of terminating.
    logger.warn({ missionId: input.missionId, error }, 'Mission stopped on a recoverable error; leaving it resumable instead of failing it');
    await recordRecoverableStop(deps, input, workflowId, error, startTime);
    return;
  }
  logger.error({ missionId: input.missionId, error }, 'Mission workflow failed');
  await missionPersistence.persistMissionState({
    missionId: input.missionId,
    tenantId: input.tenantId || '',
    assistantId: input.assistantId || '',
    status: 'failed',
    controlState: 'running',
    currentStep: 0,
    totalSteps: 1,
    history: [{ step: 0, status: 'failed' as const, startedAt: startTime, completedAt: Date.now(), error }],
    input,
    error,
    startedAt: startTime,
    completedAt: Date.now(),
    createdAt: startTime,
    updatedAt: Date.now(),
  });
  await eventBroadcaster.broadcastMissionUpdate({
    type: 'mission_failed',
    missionId: input.missionId,
    workflowId,
    status: 'failed',
    error,
    timestamp: Date.now(),
  });
}
