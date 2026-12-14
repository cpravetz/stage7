import { PersistedMissionControlRecord } from '../../MissionPersistence';
import { MissionEventBroadcaster } from '../../MissionStarter';
import { MissionPersistence } from '../../MissionPersistence';

export interface PauseTerminateDeps {
  missionPersistence: MissionPersistence;
  eventBroadcaster: MissionEventBroadcaster;
}

export function createPauseTerminateLogic(deps: PauseTerminateDeps) {
  const { missionPersistence, eventBroadcaster } = deps;

  async function pauseMission(workflowId: string): Promise<'pausing' | 'paused'> {
    const missionId = workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;
    const record: PersistedMissionControlRecord | null = await missionPersistence.getPersistedMissionControlRecord(missionId);
    if (!record) throw new Error(`Mission ${missionId} was not found`);
    if (record.status === 'paused' || record.controlState === 'paused') return 'paused';
    if (record.status !== 'running') {
      throw new Error(`Cannot pause mission ${missionId} while it is ${record.status || 'unknown'}`);
    }
    if (record.controlState === 'terminate_requested' || record.controlState === 'terminated') {
      throw new Error(`Cannot pause mission ${missionId} while termination is pending`);
    }
    if (record.controlState !== 'pause_requested') {
      await missionPersistence.updatePersistedMissionControl(missionId, 'running', 'pause_requested');
    }
    return 'pausing';
  }

  async function terminateMission(workflowId: string): Promise<'stopping' | 'canceled' | 'already_finished'> {
    const missionId = workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;
    const record: PersistedMissionControlRecord | null = await missionPersistence.getPersistedMissionControlRecord(missionId);
    if (!record) throw new Error(`Mission ${missionId} was not found`);
    if (record.status === 'canceled' || record.controlState === 'terminated') return 'canceled';
    if (record.status !== 'running' && record.status !== 'paused') return 'already_finished';
    if (record.status === 'paused' || record.controlState === 'paused') {
      await missionPersistence.updatePersistedMissionControl(missionId, 'canceled', 'terminated');
      await eventBroadcaster.broadcastMissionUpdate({
        type: 'mission_canceled',
        missionId,
        workflowId: `mission-${missionId}`,
        status: 'canceled',
        timestamp: Date.now(),
      });
      return 'canceled';
    }
    if (record.controlState !== 'terminate_requested') {
      await missionPersistence.updatePersistedMissionControl(missionId, 'running', 'terminate_requested');
    }
    return 'stopping';
  }

  return { pauseMission, terminateMission };
}
