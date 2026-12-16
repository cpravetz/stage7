import { MissionPendingInteraction } from '../../../../types/workflow';
import { MissionStarter } from '../../MissionStarter';
import { MissionPersistence } from '../../MissionPersistence';
import { MissionAwaitingInputError } from '../../../MissionClient';

export interface DirectRunDeps {
  missionPersistence: MissionPersistence;
  missionStarter: MissionStarter;
  hasDirectMissionRun?: (missionId: string) => boolean;
  clearDirectMissionRun?: (missionId: string) => void;
  getActiveOrchestrator?: (missionId: string) => unknown;
}

export function createDirectRunHandler(deps: DirectRunDeps) {
  const { missionPersistence, missionStarter, hasDirectMissionRun, clearDirectMissionRun, getActiveOrchestrator } = deps;

  async function isDirectMissionRun(missionId: string): Promise<boolean> {
    if (hasDirectMissionRun) return hasDirectMissionRun(missionId);
    const starter = missionStarter as MissionStarter & {
      hasDirectMissionRun?: (missionId: string) => boolean;
    };
    return typeof starter.hasDirectMissionRun === 'function'
      ? starter.hasDirectMissionRun(missionId)
      : false;
  }

  async function clearDirectMissionRunEntry(missionId: string): Promise<void> {
    if (clearDirectMissionRun) {
      clearDirectMissionRun(missionId);
      return;
    }
    const starter = missionStarter as MissionStarter & {
      clearDirectMissionRun?: (missionId: string) => void;
    };
    if (typeof starter.clearDirectMissionRun === 'function') {
      starter.clearDirectMissionRun(missionId);
    }
  }

  async function checkDirectRun(
    missionId: string,
    pendingInteraction?: MissionPendingInteraction,
  ): Promise<'running' | undefined> {
    if (await isDirectMissionRun(missionId)) {
      const orchestratorActive = getActiveOrchestrator
        ? getActiveOrchestrator(missionId)
        : (await import('../../../../planner/MissionOrchestrator')).MissionOrchestrator.getActive(missionId);
      if (orchestratorActive) {
        if (pendingInteraction) {
          throw new MissionAwaitingInputError(pendingInteraction.question);
        }
        await missionPersistence.updatePersistedMissionControl(missionId, 'running', 'running');
        return 'running';
      }
      await clearDirectMissionRunEntry(missionId);
    }
    return undefined;
  }

  return { isDirectMissionRun, clearDirectMissionRunEntry, checkDirectRun };
}
