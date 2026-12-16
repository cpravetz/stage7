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

type LaunchArgs = {
  missionId: string;
  record: PersistedMissionControlRecord;
  input: WorkflowInput;
  pendingInteraction?: MissionPendingInteraction;
  interactionResponse?: string;
  clarificationAnswers?: string[];
  canResumeFromTerminal: boolean;
  hasUserMessage: boolean;
};

function buildResumeInput(args: LaunchArgs): WorkflowInput {
  const { input, clarificationAnswers, interactionResponse, canResumeFromTerminal, hasUserMessage } = args;
  const userMessage = hasUserMessage ? interactionResponse : undefined;
  return {
    ...input,
    ...(clarificationAnswers
      ? { clarificationAnswers: [...clarificationAnswers] }
      : {}),
    ...(interactionResponse && !canResumeFromTerminal ? { interactionResponse } : {}),
    ...(userMessage && canResumeFromTerminal ? { userMessages: [userMessage] } : {}),
  };
}

function resumedOutputFor(args: LaunchArgs) {
  const { record, pendingInteraction } = args;
  return pendingInteraction && record.output
    ? {
        ...record.output,
        outputs: {
          ...record.output.outputs,
          status: 'running',
          pendingInteraction: undefined,
        },
      }
    : undefined;
}

async function resolveResumeCheckpoint(deps: ResumeLaunchDeps, args: LaunchArgs) {
  const { missionId, record, pendingInteraction, clarificationAnswers, canResumeFromTerminal } = args;
  const awaitingClarification = record.output?.outputs?.status === 'awaiting_clarification'
    && Boolean(clarificationAnswers?.length);
  if ((record.status === 'pending' || awaitingClarification) && !canResumeFromTerminal) return undefined;
  if (canResumeFromTerminal) return undefined;
  return deps.loadPersistedCheckpoint
    ? await deps.loadPersistedCheckpoint(missionId, pendingInteraction)
    : undefined;
}

async function claimLeaseAndPersist(deps: ResumeLaunchDeps, args: LaunchArgs, resumeInput: WorkflowInput, resumedOutput: ReturnType<typeof resumedOutputFor>): Promise<boolean> {
  const { missionId } = args;
  const leaseClaimed = await deps.recoveryLeaseManager.claimDirectRecoveryLease(missionId);
  if (leaseClaimed === false) {
    throw new Error(`Cannot resume mission ${missionId}: another process still owns its execution lease`);
  }
  try {
    await deps.missionPersistence.updatePersistedMissionControl(missionId, 'running', 'running', resumeInput, resumedOutput);
  } catch (error) {
    if (leaseClaimed) await deps.recoveryLeaseManager.releaseDirectRecoveryLease(missionId);
    throw error;
  }
  return leaseClaimed === true;
}

export function createResumeLaunchHandler(deps: ResumeLaunchDeps) {
  async function launchResume(args: LaunchArgs): Promise<'resuming'> {
    const { missionId } = args;
    const resumeInput = buildResumeInput(args);
    const resumedOutput = resumedOutputFor(args);
    const checkpoint = await resolveResumeCheckpoint(deps, args);
    const leaseClaimed = await claimLeaseAndPersist(deps, args, resumeInput, resumedOutput);
    await deps.missionStarter.startMission(resumeInput, checkpoint, leaseClaimed, true);
    await deps.eventBroadcaster.broadcastMissionUpdate({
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
