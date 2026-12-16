import { WorkflowInput } from '../../../../types/workflow';
import { MissionPersistence } from '../../MissionPersistence';
import { MissionEventBroadcaster } from '../../MissionStarter';
import { sanitizeAgentMessage } from '@stage7/shared';

export interface RecordRecoverableStopDeps {
  missionPersistence: MissionPersistence;
  eventBroadcaster: MissionEventBroadcaster;
}

export function createRecordRecoverableStop(deps: RecordRecoverableStopDeps) {
  const { missionPersistence, eventBroadcaster } = deps;

  async function recordRecoverableStop(
    input: WorkflowInput,
    workflowId: string,
    error: string,
    startTime: number,
  ): Promise<void> {
    await missionPersistence.persistMissionState({
      missionId: input.missionId,
      tenantId: input.tenantId || '',
      assistantId: input.assistantId || '',
      status: 'incomplete',
      controlState: 'running',
      currentStep: 0,
      totalSteps: 1,
      history: [{ step: 0, status: 'incomplete' as const, startedAt: startTime, completedAt: Date.now(), error }],
      input,
      error,
      startedAt: startTime,
      completedAt: Date.now(),
      createdAt: startTime,
      updatedAt: Date.now(),
    });
    await eventBroadcaster.broadcastMissionUpdate({
      type: 'mission_incomplete',
      missionId: input.missionId,
      workflowId,
      status: 'incomplete',
      error,
      data: {
        reason: sanitizeAgentMessage(error, '').text
          || 'A temporary service problem interrupted the mission. It can continue from its saved progress.',
        recoverable: true,
      },
    });
  }

  return { recordRecoverableStop };
}
