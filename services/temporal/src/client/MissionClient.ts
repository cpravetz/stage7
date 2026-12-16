import { randomUUID } from 'node:crypto';
import { runMissionDirect } from '../activities/missionActivity';
import { logger, httpRequest, interServiceTimeoutMs, llmCallTimeoutMs, getBrainUrl } from '@stage7/shared';
import { MissionActivityCheckpoint, MissionPendingInteraction, WorkflowInput, WorkflowResult } from '../types/workflow';
import { MissionTerminationRequestedError } from '../types/missionControl';
import { MissionOrchestrator } from '../planner/MissionOrchestrator';
import { DistillationKnowledgeStore } from '../services/DistillationKnowledgeStore';
import { TemporalClient } from './TemporalClient';
import {
  RecoveryLeaseManager,
  MissionPersistence,
  MissionStarter,
  MissionResumer,
  MissionRecoveryClient,
  MissionEventBroadcaster,
  MissionQueryClient,
  WatchManager,
  MissionDeletionManager,
  MessageClassifier,
  isWorkflowAlreadyStartedError,
} from './mission';

const DIRECT_RECOVERY_LEASE_DURATION_MS = 90_000;
const DIRECT_RECOVERY_LEASE_RENEWAL_MS = 30_000;

function reviewGapSummary(gap: string): string {
  const friendly = gap.replace(/\baction receipt(s?)\b/gi, 'recorded result$1');
  const complete = sanitizeAgentMessage(friendly, '').text;
  if (complete) return complete.length > 1000 ? `${complete.slice(0, 997)}...` : complete;
  const firstSentence = friendly.split(/(?<=[.!?])\s+/)[0] || '';
  const summary = sanitizeAgentMessage(firstSentence, '').text;
  return summary.length > 1000 ? `${summary.slice(0, 997)}...` : summary;
}

function sanitizeAgentMessage(message: string, fallback: string): { text: string } {
  if (!message || typeof message !== 'string') return { text: fallback };
  return { text: message.trim() };
}

export interface PersistedMissionControlRecord {
  missionId?: string;
  status?: string;
  controlState?: 'running' | 'pause_requested' | 'paused' | 'terminate_requested' | 'terminated';
  pendingDeletion?: boolean;
  input?: WorkflowInput;
  output?: { outputs?: { status?: string; pendingInteraction?: MissionPendingInteraction } };
}

export function missionIdFromWorkflowId(workflowId: string): string {
  return workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;
}

const LLM_EXHAUSTION_PATTERNS: RegExp[] = [
  /MODEL_SELECTION_EXHAUSTED/i,
  /\bMODEL_EXHAUSTED\b/,
  /exhausted every eligible model/i,
  /no (?:eligible|available) (?:llm|model|provider)/i,
  /all models (?:are )?unavailable/i,
  /no llm (?:provider )?(?:available|configured)/i,
  /model routing made no progress/i,
  /every eligible model was attempted/i,
];

function missionFailureEndState(error: unknown, message: string): 'failed' | 'recoverable' {
  const failureCode = typeof (error as { failureCode?: unknown })?.failureCode === 'string'
    ? (error as { failureCode: string }).failureCode
    : undefined;
  if (failureCode === 'MODEL_EXHAUSTED') return 'failed';
  return LLM_EXHAUSTION_PATTERNS.some((pattern) => pattern.test(message)) ? 'failed' : 'recoverable';
}

export function missionStatus(result: unknown): WorkflowResult['status'] {
  const outputs = result && typeof result === 'object'
    ? (result as { outputs?: { status?: string } }).outputs
    : undefined;
  if (
    outputs?.status === 'awaiting_review'
    || outputs?.status === 'awaiting_clarification'
    || outputs?.status === 'awaiting_user_input'
    || outputs?.status === 'awaiting_permission'
    || outputs?.status === 'rejected_at_phase'
  ) {
    return 'awaiting_review';
  }
  return outputs?.status === 'completed' ? 'completed' : 'incomplete';
}

export class MissionAwaitingInputError extends Error {
  constructor(readonly question?: string) {
    super('A non-empty response is required for the pending mission question');
    this.name = 'MissionAwaitingInputError';
  }
}

export function isMissionAwaitingInputError(error: unknown): boolean {
  return error instanceof MissionAwaitingInputError
    || (error instanceof Error && error.name === 'MissionAwaitingInputError');
}

export class MissionClient {
  private readonly directMissionRuns = new Set<string>();
  private readonly missionStartedEmitted = new Set<string>();
  private readonly recoveryLeaseOwnerId: string;

  readonly recoveryLeaseManager: RecoveryLeaseManager;
  readonly missionPersistence: MissionPersistence;
  readonly missionStarter: MissionStarter;
  readonly missionResumer: MissionResumer;
  readonly missionRecoveryClient: MissionRecoveryClient;
  readonly eventBroadcaster: MissionEventBroadcaster;
  readonly missionQueryClient: MissionQueryClient;
  readonly watchManager: WatchManager;
  readonly missionDeletionManager: MissionDeletionManager;
  readonly messageClassifier: MessageClassifier;

  private readonly temporal: TemporalClient;
  private readonly directMissionRunner: typeof runMissionDirect = runMissionDirect;

  constructor(
    _namespace = 'default',
    directMissionRunner: typeof runMissionDirect = runMissionDirect,
    temporal: TemporalClient = new TemporalClient(),
  ) {
    this.recoveryLeaseOwnerId = randomUUID();
    this.temporal = temporal;
    this.directMissionRunner = directMissionRunner;

    this.recoveryLeaseManager = new RecoveryLeaseManager(this.recoveryLeaseOwnerId);

    this.eventBroadcaster = new MissionEventBroadcaster({
      httpRequest,
      interServiceTimeoutMs,
    });

    this.missionPersistence = new MissionPersistence({
      broadcastMissionUpdate: this.eventBroadcaster.broadcastMissionUpdate.bind(this.eventBroadcaster),
    });

    this.missionStarter = new MissionStarter(
      this.temporal,
      this.missionPersistence,
      this.recoveryLeaseManager,
      this.eventBroadcaster,
      httpRequest,
      interServiceTimeoutMs,
      llmCallTimeoutMs,
      getBrainUrl,
      undefined, // missionOrchestrator not used
    );

    this.missionResumer = new MissionResumer({
      missionPersistence: this.missionPersistence,
      recoveryLeaseManager: this.recoveryLeaseManager,
      missionStarter: this.missionStarter,
      eventBroadcaster: this.eventBroadcaster,
      httpRequest,
      interServiceTimeoutMs,
      hasDirectMissionRun: (missionId) => this.missionStarter.hasDirectMissionRun(missionId),
      clearDirectMissionRun: (missionId) => this.missionStarter.clearDirectMissionRun(missionId),
      getActiveOrchestrator: (missionId) => MissionOrchestrator.getActive(missionId),
      loadPersistedCheckpoint: (missionId, pendingInteraction) => this.missionRecoveryClient.loadPersistedCheckpoint(missionId, pendingInteraction),
    });

    this.missionRecoveryClient = new MissionRecoveryClient({
      missionPersistence: this.missionPersistence,
      recoveryLeaseManager: this.recoveryLeaseManager,
      missionStarter: this.missionStarter,
      eventBroadcaster: this.eventBroadcaster,
      httpRequest,
      interServiceTimeoutMs,
      hasDirectMissionRun: (missionId) => this.missionStarter.hasDirectMissionRun(missionId),
    });

    this.missionQueryClient = new MissionQueryClient({
      httpRequest,
      interServiceTimeoutMs,
    });

    this.watchManager = new WatchManager({
      temporal: this.temporal,
      eventBroadcaster: this.eventBroadcaster,
      missionPersistence: this.missionPersistence,
      httpRequest,
      interServiceTimeoutMs,
    });

    this.missionDeletionManager = new MissionDeletionManager({
      missionPersistence: this.missionPersistence,
      missionResumer: this.missionResumer,
      httpRequest,
      interServiceTimeoutMs,
    });

    this.messageClassifier = new MessageClassifier({
      missionPersistence: this.missionPersistence,
      httpRequest,
      llmCallTimeoutMs,
      getBrainUrl,
    });

    logger.info('Using Stage7 in-process workflow runner backed by Artifacts');
  }

  getRuntimeStatus(): {
    executionMode: 'artifacts-backed-direct';
    activeMissions: number;
    activeWatchLoops: number;
    artifactsConfigured: boolean;
  } {
    return {
      executionMode: 'artifacts-backed-direct',
      activeMissions: this.directMissionRuns.size,
      activeWatchLoops: this.watchManager.getActiveWatchLoopCount(),
      artifactsConfigured: Boolean(process.env.ARTIFACTS_URL),
    };
  }

  async startMission(
    input: WorkflowInput,
    checkpoint?: MissionActivityCheckpoint,
    recoveryLeaseAlreadyClaimed = false,
    isResume = false,
  ): Promise<string> {
    return this.missionStarter.startMission(input, checkpoint, recoveryLeaseAlreadyClaimed, isResume);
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
    return this.missionResumer.resumeMission(workflowId, continuation);
  }

  async pauseMission(workflowId: string): Promise<'pausing' | 'paused'> {
    return this.missionResumer.pauseMission(workflowId);
  }

  async terminateMission(workflowId: string): Promise<'stopping' | 'canceled' | 'already_finished'> {
    return this.missionResumer.terminateMission(workflowId);
  }

  async deleteMission(workflowId: string): Promise<'deleted' | 'stopping'> {
    return this.missionDeletionManager.deleteMission(workflowId);
  }

  async recoverInFlightMissions(): Promise<number> {
    return this.missionRecoveryClient.recoverInFlightMissions();
  }

  async getMissionResult(workflowId: string): Promise<WorkflowResult | null> {
    return this.missionQueryClient.getMissionResult(workflowId);
  }

  async listMissions(): Promise<Array<{
    workflowId: string;
    status: string;
    missionId: string;
    prompt?: string;
    assistantId?: string;
    tenantId?: string;
    createdBy?: string;
    startedAt?: string;
    completedAt?: string;
  }>> {
    return this.missionQueryClient.listMissions();
  }

  async startWatch(watchId: string): Promise<string> {
    return this.watchManager.startWatch(watchId);
  }

  async startWatchOrchestrator(watchId: string): Promise<string> {
    return this.watchManager.startWatchOrchestrator(watchId);
  }

  async broadcastMissionUpdate(event: Record<string, unknown>, options?: { requirePersistence?: boolean }): Promise<void> {
    return this.eventBroadcaster.broadcastMissionUpdate(event, options);
  }

  async classifyUserMessageForPendingInteraction(
    missionId: string,
    userMessage: string,
    pendingInteraction: MissionPendingInteraction,
  ): Promise<'ANSWER' | 'FEEDBACK' | 'UNCLEAR'> {
    return this.messageClassifier.classifyUserMessageForPendingInteraction(missionId, userMessage, pendingInteraction);
  }

  static missionIdFromWorkflowId(workflowId: string): string {
    return workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;
  }

  static isMissionAwaitingInputError(error: unknown): boolean {
    return error instanceof MissionAwaitingInputError
      || (error instanceof Error && error.name === 'MissionAwaitingInputError');
  }

  static isWorkflowAlreadyStartedError(error: unknown): boolean {
    return isWorkflowAlreadyStartedError(error);
  }

  static missionStatus(result: unknown): WorkflowResult['status'] {
    const outputs = result && typeof result === 'object'
      ? (result as { outputs?: { status?: string } }).outputs
      : undefined;
    if (
      outputs?.status === 'awaiting_review'
      || outputs?.status === 'awaiting_clarification'
      || outputs?.status === 'awaiting_user_input'
      || outputs?.status === 'awaiting_permission'
      || outputs?.status === 'rejected_at_phase'
    ) {
      return 'awaiting_review';
    }
    return outputs?.status === 'completed' ? 'completed' : 'incomplete';
  }
}
