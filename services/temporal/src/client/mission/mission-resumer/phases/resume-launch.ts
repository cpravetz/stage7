import {
  MissionActivityCheckpoint,
  MissionPendingInteraction,
  WorkflowInput,
} from '../../../../types/workflow';
import { PersistedMissionControlRecord } from '../../MissionPersistence';
import { MissionStarter, MissionEventBroadcaster } from '../../MissionStarter';
import { MissionPersistence } from '../../MissionPersistence';
import { RecoveryLeaseManager } from '../../RecoveryLeaseManager';

export interface ResumeLaunchDeps {
  missionPersistence: MissionPersistence;
  recoveryLeaseManager: RecoveryLeaseManager;
  missionStarter: MissionStarter;
  eventBroadcaster: MissionEventBroadcaster;
  loadPersistedCheckpoint?: (missionId: string, pendingInteraction?: MissionPendingInteraction) => Promise<MissionActivityCheckpoint | undefined>;
}

export function createResumeLaunchHandler(deps: ResumeLaunchDeps) {
  const { missionPersistence, recoveryLeaseManager, missionStarter, eventBroadcaster, loadPersistedCheckpoint } = deps;

  async function launchResume(args: {
    missionId: string;
    record: PersistedMissionControlRecord;
    input: WorkflowInput;
    pendingInteraction?: MissionPendingInteraction;
    interactionResponse?: string;
    clarificationAnswers?: string[];
    canResumeFromTerminal: boolean;
    hasUserMessage: boolean;
  }): Promise<'resuming'> {
    const { missionId, record, input, pendingInteraction, interactionResponse, clarificationAnswers, canResumeFromTerminal, hasUserMessage } = args;
    const userMessage = hasUserMessage ? interactionResponse : undefined;
    const resumeInput: WorkflowInput = {
      ...input,
      ...(clarificationAnswers
        ? { clarificationAnswers: [...clarificationAnswers] }
        : {}),
      ...(interactionResponse && !canResumeFromTerminal ? { interactionResponse } : {}),
      ...(userMessage && canResumeFromTerminal ? { userMessages: [userMessage] } : {}),
    };
    const resumedOutput = pendingInteraction && record.output
      ? {
          ...record.output,
          outputs: {
            ...record.output.outputs,
            status: 'running',
            pendingInteraction: undefined,
          },
        }
      : undefined;
    const awaitingClarification = record.output?.outputs?.status === 'awaiting_clarification'
      && Boolean(clarificationAnswers?.length);
    const checkpoint = (record.status === 'pending' || awaitingClarification) && !canResumeFromTerminal
      ? undefined
      : canResumeFromTerminal
        ? undefined
        : loadPersistedCheckpoint
          ? await loadPersistedCheckpoint(missionId, pendingInteraction)
          : undefined;
    const leaseClaimed = await recoveryLeaseManager.claimDirectRecoveryLease(missionId);
    if (leaseClaimed === false) {
      throw new Error(`Cannot resume mission ${missionId}: another process still owns its execution lease`);
    }
    try {
      await missionPersistence.updatePersistedMissionControl(missionId, 'running', 'running', resumeInput, resumedOutput);
    } catch (error) {
      if (leaseClaimed) await recoveryLeaseManager.releaseDirectRecoveryLease(missionId);
      throw error;
    }
    await missionStarter.startMission(resumeInput, checkpoint, leaseClaimed === true, true);
    await eventBroadcaster.broadcastMissionUpdate({
      type: 'mission_resumed',
      missionId,
      workflowId: `mission-${missionId}`,
      status: 'running',
      timestamp: Date.now(),
    });
    return 'resuming';
  }

  return { launchResume };
}
