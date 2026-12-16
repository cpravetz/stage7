import { MissionPendingInteraction, WorkflowInput } from '../../../../types/workflow';
import { PersistedMissionControlRecord } from '../../MissionPersistence';
import type { SanitizeActionReceiptsFn } from '../helpers/receipt-sanitization';

export interface ResumeStateDeps {
  sanitizeActionReceipts: SanitizeActionReceiptsFn;
}

function sanitizePendingInteractionWith(
  sanitizeActionReceipts: SanitizeActionReceiptsFn,
  pendingInteraction: MissionPendingInteraction | undefined,
): MissionPendingInteraction | undefined {
  if (pendingInteraction?.actionReceipts) {
    return {
      ...pendingInteraction,
      actionReceipts: sanitizeActionReceipts(pendingInteraction.actionReceipts) as typeof pendingInteraction.actionReceipts,
    };
  }
  return pendingInteraction;
}

function isRunningWithoutPendingInteraction(
  record: PersistedMissionControlRecord,
  pendingInteraction: MissionPendingInteraction | undefined,
): boolean {
  return record.status === 'running'
    && !pendingInteraction
    && record.controlState !== 'pause_requested'
    && record.controlState !== 'paused';
}

function assertResumableState(
  record: PersistedMissionControlRecord,
  pendingInteraction: MissionPendingInteraction | undefined,
  hasUserMessage: boolean,
  missionId: string,
): boolean {
  const isTerminalState = record.status === 'completed' || record.status === 'canceled';
  const allowedResumeStates = [
    'pending',
    'paused',
    'awaiting_review',
    'failed',
    'incomplete',
  ];
  const canResumeFromTerminal = isTerminalState && hasUserMessage;
  const isAllowedState = allowedResumeStates.includes(record.status || '')
    || (record.status === 'running' && pendingInteraction)
    || record.controlState === 'pause_requested'
    || record.controlState === 'paused'
    || canResumeFromTerminal;
  if (!isAllowedState) {
    throw new Error(`Cannot resume mission ${missionId} while it is ${record.status || 'unknown'}`);
  }
  return canResumeFromTerminal;
}

function validatePersistedInput(
  input: WorkflowInput | undefined,
  missionId: string,
): WorkflowInput {
  if (
    !input
    || typeof input !== 'object'
    || input.missionId !== missionId
    || typeof input.prompt !== 'string'
  ) {
    throw new Error(`Cannot resume mission ${missionId}: persisted workflow input is invalid`);
  }
  return input;
}

export function createResumeStateHandler(deps: ResumeStateDeps) {
  const { sanitizeActionReceipts } = deps;
  return {
    sanitizePendingInteraction: (pendingInteraction: MissionPendingInteraction | undefined) =>
      sanitizePendingInteractionWith(sanitizeActionReceipts, pendingInteraction),
    isRunningWithoutPendingInteraction,
    assertResumableState,
    validatePersistedInput,
  };
}
