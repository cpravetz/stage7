import {
  MissionPendingInteraction,
  MissionActivityCheckpoint,
} from '../../../../types/workflow';
import { PersistedMissionControlRecord } from '../../MissionPersistence';
import { MissionStarter } from '../../MissionStarter';
import { MissionEventBroadcaster } from '../../MissionStarter';
import { MissionPersistence } from '../../MissionPersistence';
import { RecoveryLeaseManager } from '../../RecoveryLeaseManager';
import { ParseCredentialResponseFn, SanitizeActionReceiptsFn, FailedToolOutputFn, ConfiguredCredentialReferencesFn } from '../../MissionResumer';
import { createDirectRunHandler } from './direct-run';
import { createCredentialResolver } from './credential-resolution';
import { createCredentialSubmissionHandler } from './credential-submission';
import { createMcpPermissionHandler } from './mcp-permission';
import { createResumeStateHandler } from './resume-state';
import { createResumeInteractionHandler, ResumeContinuation } from './resume-interaction';
import { createResumeLaunchHandler } from './resume-launch';

export interface ResumeCoreDeps {
  missionPersistence: MissionPersistence;
  recoveryLeaseManager: RecoveryLeaseManager;
  missionStarter: MissionStarter;
  eventBroadcaster: MissionEventBroadcaster;
  httpRequest: typeof import('@stage7/shared').httpRequest;
  interServiceTimeoutMs: typeof import('@stage7/shared').interServiceTimeoutMs;
  parseCredentialResponse: ParseCredentialResponseFn;
  sanitizeActionReceipts: SanitizeActionReceiptsFn;
  failedToolOutput: FailedToolOutputFn;
  configuredCredentialReferences: ConfiguredCredentialReferencesFn;
  hasDirectMissionRun?: (missionId: string) => boolean;
  clearDirectMissionRun?: (missionId: string) => void;
  getActiveOrchestrator?: (missionId: string) => unknown;
  loadPersistedCheckpoint?: (missionId: string, pendingInteraction?: MissionPendingInteraction) => Promise<MissionActivityCheckpoint | undefined>;
}

type ResumeHandlers = ReturnType<typeof createResumeHandlers>;

function createResumeHandlers(deps: ResumeCoreDeps) {
  const { missionPersistence, recoveryLeaseManager, missionStarter, eventBroadcaster } = deps;
  const { httpRequest, interServiceTimeoutMs, parseCredentialResponse, sanitizeActionReceipts } = deps;
  const { failedToolOutput, configuredCredentialReferences, hasDirectMissionRun } = deps;
  const { clearDirectMissionRun, getActiveOrchestrator, loadPersistedCheckpoint } = deps;
  const directRun = createDirectRunHandler({
    missionPersistence,
    missionStarter,
    hasDirectMissionRun,
    clearDirectMissionRun,
    getActiveOrchestrator,
  });
  const credentialResolver = createCredentialResolver({ parseCredentialResponse, configuredCredentialReferences });
  const credentialSubmission = createCredentialSubmissionHandler({
    httpRequest,
    interServiceTimeoutMs,
    sanitizeActionReceipts,
    failedToolOutput,
    resolveCredentials: credentialResolver.resolveCredentials,
  });
  const mcpPermission = createMcpPermissionHandler({ httpRequest, interServiceTimeoutMs });
  const resumeState = createResumeStateHandler({ sanitizeActionReceipts });
  const resumeInteraction = createResumeInteractionHandler({
    handleCredentialRequest: credentialSubmission.handleCredentialRequest,
    handleMcpPermission: mcpPermission.handleMcpPermission,
  });
  const resumeLaunch = createResumeLaunchHandler({
    missionPersistence,
    recoveryLeaseManager,
    missionStarter,
    eventBroadcaster,
    loadPersistedCheckpoint,
  });
  return { directRun, resumeState, resumeInteraction, resumeLaunch };
}

export function createResumeCore(deps: ResumeCoreDeps) {
  const { missionPersistence } = deps;
  const handlers: ResumeHandlers = createResumeHandlers(deps);
  const { directRun, resumeState, resumeInteraction, resumeLaunch } = handlers;

  async function resumeMission(
    workflowId: string,
    continuation: ResumeContinuation = {},
  ): Promise<'running' | 'resuming'> {
    const missionId = workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;
    const record: PersistedMissionControlRecord | null = await missionPersistence.getPersistedMissionControlRecord(missionId);
    if (!record) throw new Error(`Mission ${missionId} was not found`);
    if (record.controlState === 'terminate_requested' || record.controlState === 'terminated') {
      throw new Error(`Cannot resume mission ${missionId} while termination is pending`);
    }
    let pendingInteraction = resumeState.sanitizePendingInteraction(record.output?.outputs?.pendingInteraction);
    if (resumeState.isRunningWithoutPendingInteraction(record, pendingInteraction)) {
      return 'running';
    }
    const hasUserMessage = Boolean(continuation.interactionResponse?.trim());
    const canResumeFromTerminal = resumeState.assertResumableState(record, pendingInteraction, hasUserMessage, missionId);
    const directRunResult = await directRun.checkDirectRun(missionId, pendingInteraction);
    if (directRunResult) return directRunResult;
    const input = resumeState.validatePersistedInput(record.input, missionId);
    const prepared = await resumeInteraction.prepareInteractionResponse({ pendingInteraction, continuation, record });
    pendingInteraction = prepared.pendingInteraction;
    return resumeLaunch.launchResume({
      missionId,
      record,
      input,
      pendingInteraction,
      interactionResponse: prepared.interactionResponse,
      clarificationAnswers: continuation.clarificationAnswers,
      canResumeFromTerminal,
      hasUserMessage,
    });
  }

  return { resumeMission };
}
