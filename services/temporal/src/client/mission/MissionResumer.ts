import {
  logger,
  Plan,
  PlanSchema,
  sanitizeAgentMessage,
  Stage7Error,
  httpRequest as sharedHttpRequest,
  interServiceTimeoutMs as sharedInterServiceTimeoutMs,
} from '@stage7/shared';
import { MissionActivityCheckpoint, MissionPendingInteraction, WorkflowInput } from '../../types/workflow';
import { MissionTerminationRequestedError } from '../../types/missionControl';
import { getMissionResumeProgress } from '../../recovery/missionProgress';
import { MissionOrchestrator } from '../../planner/MissionOrchestrator';
import { MissionAwaitingInputError } from '../MissionClient';
import { MissionPersistence, PersistedMissionControlRecord } from './MissionPersistence';
import { RecoveryLeaseManager } from './RecoveryLeaseManager';
import { MissionEventBroadcaster, MissionStarter } from './MissionStarter';

// Re-export error class for external consumers
export { MissionTerminationRequestedError };

// Import helper functions directly (synchronous)
import {
  failedToolOutput,
  type FailedToolOutputFn,
} from './mission-resumer/helpers/tool-output';

import {
  parseCredentialResponse,
  type ParseCredentialResponseFn,
} from './mission-resumer/helpers/credential-response';

import {
  sanitizeActionReceipts,
  type SanitizeActionReceiptsFn,
} from './mission-resumer/helpers/receipt-sanitization';

import {
  configuredCredentialReferences,
  type ConfiguredCredentialReferencesFn,
} from './mission-resumer/helpers/configured-credentials';

// Re-export all helper functions and types from mission-resumer submodules
export {
  failedToolOutput,
  type FailedToolOutputFn,
  parseCredentialResponse,
  type ParseCredentialResponseFn,
  sanitizeActionReceipts,
  type SanitizeActionReceiptsFn,
  configuredCredentialReferences,
  type ConfiguredCredentialReferencesFn,
} from './mission-resumer';

// Also re-export from credential-aliases
export {
  normalizeSecretName,
  COMMON_CREDENTIAL_ALIASES,
  candidateSecretNames,
  credentialKeyForMention,
} from './mission-resumer/helpers/credential-aliases';

export interface MissionResumerHelpers {
  parseCredentialResponse?: ParseCredentialResponseFn;
  sanitizeActionReceipts?: SanitizeActionReceiptsFn;
  configuredCredentialReferences?: ConfiguredCredentialReferencesFn;
  failedToolOutput?: FailedToolOutputFn;
  hasDirectMissionRun?: (missionId: string) => boolean;
  clearDirectMissionRun?: (missionId: string) => void;
  getActiveOrchestrator?: (missionId: string) => unknown;
  loadPersistedCheckpoint?: (
    missionId: string,
    pendingInteraction?: MissionPendingInteraction,
  ) => Promise<MissionActivityCheckpoint | undefined>;
}

export interface MissionResumerDeps extends MissionResumerHelpers {
  missionPersistence: MissionPersistence;
  recoveryLeaseManager: RecoveryLeaseManager;
  missionStarter: MissionStarter;
  eventBroadcaster: MissionEventBroadcaster;
  httpRequest?: typeof sharedHttpRequest;
  interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs;
}

export class MissionResumer {
  private readonly missionPersistence: MissionPersistence;
  private readonly recoveryLeaseManager: RecoveryLeaseManager;
  private readonly missionStarter: MissionStarter;
  private readonly eventBroadcaster: MissionEventBroadcaster;
  private readonly httpRequest: typeof sharedHttpRequest;
  private readonly interServiceTimeoutMs: typeof sharedInterServiceTimeoutMs;
  private readonly parseCredentialResponse: ParseCredentialResponseFn;
  private readonly sanitizeActionReceipts: SanitizeActionReceiptsFn;
  private readonly configuredCredentialReferences: ConfiguredCredentialReferencesFn;
  private readonly failedToolOutput: FailedToolOutputFn;
  private readonly hasDirectMissionRunDep?: (missionId: string) => boolean;
  private readonly clearDirectMissionRunDep?: (missionId: string) => void;
  private readonly getActiveOrchestrator?: (missionId: string) => unknown;
  private readonly persistedCheckpointLoader?: (
    missionId: string,
    pendingInteraction?: MissionPendingInteraction,
  ) => Promise<MissionActivityCheckpoint | undefined>;

  // Delegate functions (initialized in constructor)
  private readonly resumeCoreDelegate: ReturnType<typeof import('./mission-resumer/phases/resume-core').createResumeCore>;
  private readonly pauseTerminateDelegate: ReturnType<typeof import('./mission-resumer/phases/pause-terminate').createPauseTerminateLogic>;
  private readonly recordRecoverableStopDelegate: ReturnType<typeof import('./mission-resumer/phases/record-recoverable-stop').createRecordRecoverableStop>;

  constructor(deps: MissionResumerDeps);
  constructor(
    missionPersistence: MissionPersistence,
    recoveryLeaseManager: RecoveryLeaseManager,
    missionStarter: MissionStarter,
    eventBroadcaster: MissionEventBroadcaster,
    httpRequest?: typeof sharedHttpRequest,
    interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs,
    helpers?: MissionResumerHelpers,
  );
  constructor(
    missionPersistenceOrDeps: MissionPersistence | MissionResumerDeps,
    recoveryLeaseManager?: RecoveryLeaseManager,
    missionStarter?: MissionStarter,
    eventBroadcaster?: MissionEventBroadcaster,
    httpRequestArg?: typeof sharedHttpRequest,
    interServiceTimeoutMsArg?: typeof sharedInterServiceTimeoutMs,
    helpersArg?: MissionResumerHelpers,
  ) {
    const deps: MissionResumerDeps = (
      missionPersistenceOrDeps
      && typeof missionPersistenceOrDeps === 'object'
      && 'missionPersistence' in missionPersistenceOrDeps
    )
      ? missionPersistenceOrDeps as MissionResumerDeps
      : {
          missionPersistence: missionPersistenceOrDeps as MissionPersistence,
          recoveryLeaseManager: recoveryLeaseManager as RecoveryLeaseManager,
          missionStarter: missionStarter as MissionStarter,
          eventBroadcaster: eventBroadcaster as MissionEventBroadcaster,
          httpRequest: httpRequestArg,
          interServiceTimeoutMs: interServiceTimeoutMsArg,
          ...(helpersArg ?? {}),
        };

    this.missionPersistence = deps.missionPersistence;
    this.recoveryLeaseManager = deps.recoveryLeaseManager;
    this.missionStarter = deps.missionStarter;
    this.eventBroadcaster = deps.eventBroadcaster;
    this.httpRequest = deps.httpRequest ?? sharedHttpRequest;
    this.interServiceTimeoutMs = deps.interServiceTimeoutMs ?? sharedInterServiceTimeoutMs;
    this.parseCredentialResponse = deps.parseCredentialResponse ?? parseCredentialResponse;
    this.sanitizeActionReceipts = deps.sanitizeActionReceipts ?? sanitizeActionReceipts;
    this.failedToolOutput = deps.failedToolOutput ?? failedToolOutput;
    this.configuredCredentialReferences = deps.configuredCredentialReferences
      ?? ((toolId, missingCredentials, options = {}) => configuredCredentialReferences(
          toolId,
          missingCredentials,
          {
            ...options,
            httpRequest: options.httpRequest ?? this.httpRequest,
            interServiceTimeoutMs: options.interServiceTimeoutMs ?? this.interServiceTimeoutMs,
          },
        ));
    this.hasDirectMissionRunDep = deps.hasDirectMissionRun;
    this.clearDirectMissionRunDep = deps.clearDirectMissionRun;
    this.getActiveOrchestrator = deps.getActiveOrchestrator;
    this.persistedCheckpointLoader = deps.loadPersistedCheckpoint;

    // Initialize delegates
    const { createResumeCore } = require('./mission-resumer/phases/resume-core');
    this.resumeCoreDelegate = createResumeCore({
      missionPersistence: this.missionPersistence,
      recoveryLeaseManager: this.recoveryLeaseManager,
      missionStarter: this.missionStarter,
      eventBroadcaster: this.eventBroadcaster,
      httpRequest: this.httpRequest,
      interServiceTimeoutMs: this.interServiceTimeoutMs,
      parseCredentialResponse: this.parseCredentialResponse,
      sanitizeActionReceipts: this.sanitizeActionReceipts,
      failedToolOutput: this.failedToolOutput,
      configuredCredentialReferences: this.configuredCredentialReferences,
      hasDirectMissionRun: this.hasDirectMissionRunDep,
      clearDirectMissionRun: this.clearDirectMissionRunDep,
      getActiveOrchestrator: this.getActiveOrchestrator,
      loadPersistedCheckpoint: this.persistedCheckpointLoader,
    });

    const { createPauseTerminateLogic } = require('./mission-resumer/phases/pause-terminate');
    this.pauseTerminateDelegate = createPauseTerminateLogic({
      missionPersistence: this.missionPersistence,
      eventBroadcaster: this.eventBroadcaster,
    });

    const { createRecordRecoverableStop } = require('./mission-resumer/phases/record-recoverable-stop');
    this.recordRecoverableStopDelegate = createRecordRecoverableStop({
      missionPersistence: this.missionPersistence,
      eventBroadcaster: this.eventBroadcaster,
    });
  }

  /**
   * Persists a stop that is NOT a mission failure: the mission stays resumable (status
   * `incomplete`) so it can continue from its saved progress once the transient cause is
   * gone. Used for every failure except LLM exhaustion.
   */
  async recordRecoverableStop(
    input: WorkflowInput,
    workflowId: string,
    error: string,
    startTime: number,
  ): Promise<void> {
    return this.recordRecoverableStopDelegate.recordRecoverableStop(input, workflowId, error, startTime);
  }

  async pauseMission(workflowId: string): Promise<'pausing' | 'paused'> {
    return this.pauseTerminateDelegate.pauseMission(workflowId);
  }

  async resumeMission(
    workflowId: string,
    continuation: {
      clarificationAnswers?: string[];
      interactionResponse?: string;
      useConfiguredCredentials?: boolean;
      continueWithMessage?: boolean;
      permissionDecision?: 'granted' | 'denied';
      permissionScope?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<'running' | 'resuming'> {
    return this.resumeCoreDelegate.resumeMission(workflowId, continuation);
  }

  async terminateMission(workflowId: string): Promise<'stopping' | 'canceled' | 'already_finished'> {
    return this.pauseTerminateDelegate.terminateMission(workflowId);
  }
}
