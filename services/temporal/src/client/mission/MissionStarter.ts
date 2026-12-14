import { runMissionDirect } from '../../activities/missionActivity';
import {
  logger,
  Plan,
  PlanSchema,
  sanitizeAgentMessage,
  Stage7Error,
  HeuristicEntry,
} from '@stage7/shared';
import {
  httpRequest as sharedHttpRequest,
  interServiceTimeoutMs as sharedInterServiceTimeoutMs,
  llmCallTimeoutMs as sharedLlmCallTimeoutMs,
  getBrainUrl as sharedGetBrainUrl,
} from '@stage7/shared';
import { MissionActivityCheckpoint, MissionPendingInteraction, WorkflowInput, WorkflowResult } from '../../types/workflow';
import { MissionTerminationRequestedError } from '../../types/missionControl';
import { MissionAwaitingInputError } from '../MissionClient';
import { isWorkflowAlreadyStartedError } from './index';
import { TemporalClient } from '../TemporalClient';
import { MissionOrchestrator } from '../../planner/MissionOrchestrator';
import { MissionPersistence } from './MissionPersistence';
import { RecoveryLeaseManager } from './RecoveryLeaseManager';
import { DistillationKnowledgeStore } from '../../services/DistillationKnowledgeStore';

function reviewGapSummary(gap: string): string {
  const friendly = gap.replace(/\baction receipt(s?)\b/gi, 'recorded result$1');
  const complete = sanitizeAgentMessage(friendly, '').text;
  if (complete) return complete.length > 1000 ? `${complete.slice(0, 997)}...` : complete;
  const firstSentence = friendly.split(/(?<=[.!?])\s+/)[0] || '';
  const summary = sanitizeAgentMessage(firstSentence, '').text;
  return summary.length > 1000 ? `${summary.slice(0, 997)}...` : summary;
}

/**
 * A mission is only failed when no LLM remains able to process prompts. Everything
 * else — service hiccups, fetch failures/timeouts, malformed agent responses, HTTP 5xx
 * from the agent runtime, tool/transport errors — is recoverable and must leave the
 * mission runnable so the orchestrator can retry incrementally.
 */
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

export interface MissionEventBroadcaster {
  broadcastMissionUpdate(event: Record<string, unknown>, options?: { requirePersistence?: boolean }): Promise<void>;
}

export class MissionStarter {
  private readonly directMissionRuns = new Set<string>();
  private readonly missionStartedEmitted = new Set<string>();
  private readonly directMissionRunner: typeof runMissionDirect = runMissionDirect;
  private directLeaseClaimed = false;

  constructor(
    private readonly temporal: TemporalClient,
    private readonly missionPersistence: MissionPersistence,
    private readonly recoveryLeaseManager: RecoveryLeaseManager,
    private readonly eventBroadcaster: MissionEventBroadcaster,
    private readonly httpRequest: typeof sharedHttpRequest,
    private readonly interServiceTimeoutMs: typeof sharedInterServiceTimeoutMs,
    private readonly llmCallTimeoutMs: typeof sharedLlmCallTimeoutMs,
    private readonly getBrainUrl: typeof sharedGetBrainUrl,
    private readonly missionOrchestrator?: MissionOrchestrator,
  ) {}

  hasDirectMissionRun(missionId: string): boolean {
    return this.directMissionRuns.has(missionId);
  }

  clearDirectMissionRun(missionId: string): void {
    this.directMissionRuns.delete(missionId);
  }

  private async persistRunningState(input: WorkflowInput): Promise<void> {
    const existing = await this.missionPersistence.getPersistedMissionControlRecord(input.missionId).catch(() => null);
    const startedAt = existing ? (existing as { startedAt?: number }).startedAt ?? Date.now() : Date.now();
    // Ensure input has all optional fields to avoid validation issues
    const normalizedInput: WorkflowInput = {
      missionId: input.missionId,
      tenantId: input.tenantId || "",
      assistantId: input.assistantId || "",
      createdBy: input.createdBy || undefined,
      prompt: input.prompt || "",
      contextChunks: input.contextChunks || [],
      metadata: input.metadata || {},
      startedAt: input.startedAt || startedAt,
      resumeFromPhaseId: input.resumeFromPhaseId || undefined,
      resumeFromTaskId: input.resumeFromTaskId || undefined,
      completedPhases: input.completedPhases || [],
      completedTasks: input.completedTasks || [],
      retryGuidance: input.retryGuidance || undefined,
      clarificationAnswers: input.clarificationAnswers || undefined,
      interactionResponse: input.interactionResponse || undefined,
    };
    await this.missionPersistence.persistMissionState({
      missionId: normalizedInput.missionId,
      tenantId: normalizedInput.tenantId,
      assistantId: normalizedInput.assistantId,
      status: "running",
      controlState: "running",
      currentStep: 0,
      totalSteps: 1,
      startedAt,
      history: [{ step: 0, status: "running" as const, startedAt, completedAt: undefined, result: null, error: undefined }],
      input: normalizedInput,
      output: null,
      error: undefined,
      completedAt: undefined,
      createdAt: startedAt,
      updatedAt: startedAt,
    });
  }

  private async persistFinalState(
    input: WorkflowInput,
    result: WorkflowResult,
    startTime: number,
  ): Promise<void> {
    const historyStatus: 'pending' | 'running' | 'completed' | 'failed' | 'canceled' | 'awaiting_review' | 'incomplete' =
      result.status === 'completed'
        ? 'completed'
        : result.status === 'failed'
          ? 'failed'
          : result.status === 'canceled'
            ? 'canceled'
          : result.status === 'awaiting_review'
            ? 'awaiting_review'
            : 'incomplete';

    const history: Array<{
      step: number;
      status: 'pending' | 'running' | 'completed' | 'failed' | 'canceled' | 'awaiting_review' | 'incomplete';
      startedAt?: number;
      completedAt?: number;
      result?: unknown;
      error?: string;
    }> = [
      {
        step: 0,
        status: historyStatus,
        startedAt: result.startedAt,
        completedAt: result.completedAt,
        ...(result.status === 'completed' ? { result: result.output } : {}),
          ...(result.status === 'failed' || result.status === 'canceled' ? { error: result.error } : {}),
      },
    ];

    const persistedInput = { ...input };
    delete persistedInput.interactionResponse;
    await this.missionPersistence.persistMissionState({
      missionId: input.missionId,
      tenantId: input.tenantId || '',
      assistantId: input.assistantId || '',
      status: result.status,
      controlState: result.status === 'canceled' ? 'terminated' : 'running',
      currentStep: 1,
      totalSteps: 1,
      history,
      input: persistedInput,
      output: result.output,
      error: result.error,
      startedAt: result.startedAt,
      completedAt: result.completedAt,
      createdAt: startTime,
      updatedAt: Date.now(),
    });
  }

  async startMission(
    input: WorkflowInput,
    checkpoint?: MissionActivityCheckpoint,
    recoveryLeaseClaimed?: boolean,
    isResume?: boolean,
  ): Promise<string> {
    const rawMissionId = (input.missionId || '').replace(/^mission-+/i, '');
    if (rawMissionId !== input.missionId) {
      input.missionId = rawMissionId;
    }
    const missionId = input.missionId;
    const workflowId = `mission-${missionId}`;
    logger.info({ missionId, assistantId: input.assistantId }, 'Starting mission');
    if (input.metadata?.scheduled === true && !isResume) {
      if (await this.missionPersistence.isPersistedScheduledOccurrence(input)) {
        logger.info({ missionId: input.missionId }, 'Scheduled mission occurrence already exists; not starting a duplicate');
        return workflowId;
      }
    }

    if (this.directMissionRuns.has(input.missionId) || MissionOrchestrator.getActive(input.missionId)) {
      logger.info({ missionId: input.missionId }, 'Mission already running in this process; not starting a duplicate');
      return workflowId;
    }
    this.directMissionRuns.add(input.missionId);
    let leaseClaimed = recoveryLeaseClaimed ?? false;

    try {
      const isMissionResume = Boolean(
        input.retryGuidance
        || input.metadata?.retriedFrom
        || input.resumeFromPhaseId
        || input.resumeFromTaskId
        || input.completedPhases?.length
        || input.completedTasks?.length
      );
      if (!checkpoint && isMissionResume) {
        checkpoint = await this.loadRetryCheckpoint(input);
      }

      if (!recoveryLeaseClaimed) {
        const claimed = await this.recoveryLeaseManager.claimDirectRecoveryLease(input.missionId);
        if (claimed === false) {
          logger.info({ missionId: input.missionId }, 'Another Temporal process owns the direct mission lease');
          this.directMissionRuns.delete(input.missionId);
          return workflowId;
        }
        leaseClaimed = claimed === true;
      }
      if (leaseClaimed) this.recoveryLeaseManager.startRecoveryLeaseRenewal(input.missionId);

      // Claim direct execution before writing running state, so a duplicate launch
      // cannot overwrite the active owner's mission timestamps or history.
      const existingRecord = await this.missionPersistence.getPersistedMissionControlRecord(input.missionId).catch(() => null);
      const alreadyStarted = existingRecord?.status === 'running';
      const startTime = (existingRecord as any)?.startedAt ?? input.startedAt ?? Date.now();
      if (!input.startedAt) input.startedAt = startTime;
      if (!recoveryLeaseClaimed && !alreadyStarted) await this.persistRunningState(input);

      // Broadcast the mission-started event to connected WebSocket clients.
      if (!alreadyStarted && !this.missionStartedEmitted.has(input.missionId)) {
        await this.eventBroadcaster.broadcastMissionUpdate({
                type: 'mission_started',
                missionId: input.missionId,
                workflowId,
                status: 'running',
                assistantId: input.assistantId,
                timestamp: Date.now(),
        });
        this.missionStartedEmitted.add(input.missionId);
      }

      // Temporal vs direct execution: start the durable workflow when Temporal
      // can start mission workflows; otherwise execute directly in this service.
      if (await this.startDurableMissionWorkflow(workflowId, input)) {
        this.recoveryLeaseManager.stopRecoveryLeaseRenewal(input.missionId);
        if (leaseClaimed) await this.recoveryLeaseManager.releaseDirectRecoveryLease(input.missionId);
        this.directMissionRuns.delete(input.missionId);
        return workflowId;
      }

      // Direct execution path.
      this.directLeaseClaimed = leaseClaimed;
      return await this.startMissionDirect(input, checkpoint);
    } catch (error) {
      this.recoveryLeaseManager.stopRecoveryLeaseRenewal(input.missionId);
      if (leaseClaimed) await this.recoveryLeaseManager.releaseDirectRecoveryLease(input.missionId);
      this.directMissionRuns.delete(input.missionId);
      throw error;
    }
  }

  async startMissionDirect(input: WorkflowInput, checkpoint?: MissionActivityCheckpoint): Promise<string> {
    const missionId = input.missionId;
    const workflowId = `mission-${missionId}`;
    const existingRecord = await this.missionPersistence.getPersistedMissionControlRecord(missionId).catch(() => null);
    const startTime = (existingRecord as any)?.startedAt ?? input.startedAt ?? Date.now();

    // Resume from the persisted Artifacts checkpoint and execute in this service.
    const controlCheckpoint = () => this.missionPersistence.awaitDirectMissionControl(missionId);
    this.directMissionRunner(input, checkpoint, controlCheckpoint)
      .then((output) => ({
        missionId: input.missionId,
        status: missionStatus(output),
        output,
        startedAt: startTime,
        completedAt: Date.now(),
      } satisfies WorkflowResult))
      .then(async (result) => {
        await controlCheckpoint();
        await this.persistFinalState(input, result, startTime);
        const completionType = result.status === 'awaiting_review'
          ? 'mission_needs_review'
          : result.status === 'incomplete'
            ? 'mission_incomplete'
            : 'mission_completed';
        const outputDetails = result.output && typeof result.output === 'object'
          ? (result.output as { outputs?: {
            status?: string;
            gaps?: unknown;
            reason?: unknown;
            pendingInteraction?: MissionPendingInteraction;
          } }).outputs
          : undefined;
        const incompleteGaps = Array.isArray(outputDetails?.gaps)
          ? outputDetails.gaps.filter((gap): gap is string => typeof gap === 'string' && gap.trim().length > 0)
          : [];
        const reviewGaps = [...new Set(incompleteGaps.map(reviewGapSummary).filter(Boolean))];
        await this.eventBroadcaster.broadcastMissionUpdate({
          type: completionType,
          missionId: input.missionId,
          workflowId,
          status: result.status,
          ...(result.status === 'awaiting_review'
            ? {
              data: {
                reviewStatus: outputDetails?.status || 'awaiting_review',
                gaps: reviewGaps.slice(0, 8),
                omittedGapCount: Math.max(0, incompleteGaps.length - reviewGaps.slice(0, 8).length),
                ...(incompleteGaps.some((gap) => /\buncertain\b|outcome.?unknown/i.test(gap))
                  ? { outcomeUncertain: true }
                  : {}),
                ...(typeof outputDetails?.reason === 'string'
                  ? { reason: reviewGapSummary(outputDetails.reason) }
                  : {}),
                ...(outputDetails?.pendingInteraction?.taskTitle
                  ? { taskTitle: outputDetails.pendingInteraction.taskTitle }
                  : {}),
                ...(outputDetails?.pendingInteraction?.permission?.toolName
                  ? { toolName: outputDetails.pendingInteraction.permission.toolName }
                  : {}),
              },
            }
            : result.status === 'incomplete'
            ? {
              data: {
                reason: reviewGaps.length > 0
                  ? reviewGaps.join('; ')
                  : 'Produced outputs did not satisfy the mission goal',
                ...(reviewGaps.length > 0 ? { gaps: reviewGaps } : {}),
              },
            }
            : {}),
          output: result.output,
          timestamp: result.completedAt || Date.now(),
        });
        try {
          const brainUrl = this.getBrainUrl();
          const artifacts = (process.env.ARTIFACTS_URL || process.env.PERSISTENCE_URL || 'http://artifacts:4200');
          // Fetch assistant and trigger distillation via Brain service
          this.httpRequest(`${artifacts}/api/artifacts/assistants/${encodeURIComponent(input.assistantId || '')}`, { timeoutMs: this.interServiceTimeoutMs() })
            .then(async (res) => {
              if (!res.ok) return;
              const assistant = await res.json();
              // Ask brain to distill and persist whatever it returns so the
              // learning survives mission completion; prompt assembly reads
              // these entries through the knowledge store.
              const distillRes = await this.httpRequest(`${brainUrl}/api/brain/distillation/trigger`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  assistantId: input.assistantId,
                  tenantId: input.tenantId,
                  missionId: input.missionId,
                }),
                timeoutMs: this.llmCallTimeoutMs(),
              });
              if (distillRes.ok && input.assistantId) {
                const { heuristics } = (await distillRes.json()) as { heuristics?: unknown };
                if (Array.isArray(heuristics) && heuristics.length) {
                  await DistillationKnowledgeStore.getInstance().persist({
                    assistantId: input.assistantId,
                    tenantId: input.tenantId,
                    missionId: input.missionId,
                    heuristics: heuristics as HeuristicEntry[],
                  });
                }
              }
            })
            .catch(() => {});
        } catch (e) {
          // best-effort, ignore
        }
      })
      .catch(async (err: unknown) => {
        if (err instanceof MissionTerminationRequestedError) {
          const error = err.message;
          logger.info({ missionId: input.missionId }, 'Mission stopped after the current step finished safely');
          const pendingDeletion = await this.isMissionPendingDeletion(input.missionId);
          await this.missionPersistence.persistMissionState({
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
          await this.eventBroadcaster.broadcastMissionUpdate({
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
            await this.deleteMissionArtifacts(input.missionId);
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
          await this.recordRecoverableStop(input, workflowId, error, startTime);
          return;
        }
        logger.error({ missionId: input.missionId, error }, 'Mission workflow failed');
        await this.missionPersistence.persistMissionState({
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
        await this.eventBroadcaster.broadcastMissionUpdate({
          type: 'mission_failed',
          missionId: input.missionId,
          workflowId,
          status: 'failed',
          error,
          timestamp: Date.now(),
        });
      })
      .catch((finalizationError: unknown) => {
        logger.error({
          missionId: input.missionId,
          error: finalizationError instanceof Error ? finalizationError.message : String(finalizationError),
        }, 'Could not persist a terminal mission state');
      })
      .finally(async () => {
        this.recoveryLeaseManager.stopRecoveryLeaseRenewal(missionId);
        if (this.directLeaseClaimed) {
          this.directLeaseClaimed = false;
          await this.recoveryLeaseManager.releaseDirectRecoveryLease(missionId);
        }
        this.directMissionRuns.delete(missionId);
      });
    return workflowId;
  }

  /**
   * Persists a stop that is NOT a mission failure: the mission stays resumable (status
   * `incomplete`) so it can continue from its saved progress once the transient cause is
   * gone. Used for every failure except LLM exhaustion.
   */
  private async recordRecoverableStop(
    input: WorkflowInput,
    workflowId: string,
    error: string,
    startTime: number,
  ): Promise<void> {
    await this.missionPersistence.persistMissionState({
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
    await this.eventBroadcaster.broadcastMissionUpdate({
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

  private async isMissionPendingDeletion(missionId: string): Promise<boolean> {
    try {
      const record = await this.missionPersistence.getPersistedMissionControlRecord(missionId);
      return record?.pendingDeletion === true;
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'Failed to read mission deletion flag');
      return false;
    }
  }

  private async deleteMissionArtifacts(missionId: string): Promise<void> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) return;
    try {
      const response = await this.httpRequest(`${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}`, {
        method: 'DELETE',
        timeoutMs: this.interServiceTimeoutMs(),
      });
      if (!response.ok && response.status !== 404) {
        const details = (await response.text()).slice(0, 500);
        logger.warn({ missionId, status: response.status, details }, 'Failed to delete mission artifacts');
      }
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'Failed to delete mission artifacts');
    }
  }

  private async loadRetryCheckpoint(input: WorkflowInput): Promise<MissionActivityCheckpoint> {
    const plan = await this.loadPersistedPlan(input.missionId);
    if (!plan) {
      // The mission failed before a plan was ever persisted, so there is no
      // completed work to resume and no side effect to replay. The mission
      // restarts from its original prompt and plans again. Failing here would
      // leave every planning-stage failure permanently unretryable.
      logger.warn({ missionId: input.missionId }, 'No persisted plan for mission retry; restarting from the original prompt');
      return {
        version: 1,
        completedTasks: [],
        completedPhases: [],
      };
    }
    return {
      version: 1,
      plan,
      completedTasks: input.completedTasks || [],
      completedPhases: input.completedPhases || [],
    };
  }

  private async loadPersistedPlan(missionId: string): Promise<Plan | undefined> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      throw new Error('ARTIFACTS_URL is not configured');
    }
    const response = await this.fetchArtifactsWithRetry(
      `${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}/plan`,
    );
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(`Could not load persisted plan for mission ${missionId} (${response.status})`);
    }
    return PlanSchema.parse(await response.json());
  }

  private async fetchArtifactsWithRetry(
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<Response> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const response = await this.httpRequest(url, { ...init, timeoutMs: this.interServiceTimeoutMs() });
        if (response.status < 500 || attempt === 4) return response;
        lastError = new Error(`Artifacts returned HTTP ${response.status}`);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === 4) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
    }
    throw new Error(`Artifacts request failed after retries: ${lastError?.message || url}`);
  }

  private async startDurableMissionWorkflow(workflowId: string, input: WorkflowInput): Promise<boolean> {
    const temporal = this.temporal as unknown as {
      startDurableMissionWorkflow?: (workflowType: string, workflowId: string, input: WorkflowInput) => Promise<unknown>;
    };
    if (typeof temporal.startDurableMissionWorkflow !== 'function') return false;
    try {
      await temporal.startDurableMissionWorkflow('MissionWorkflow', workflowId, input);
      logger.info({ workflowId }, 'Mission workflow started durably');
      return true;
    } catch (error) {
      if (isWorkflowAlreadyStartedError(error)) {
        logger.debug({ workflowId }, 'Mission workflow already running durably');
        return true;
      }
      logger.warn(
        { workflowId, err: error instanceof Error ? error.message : String(error) },
        'Mission workflow could not be started durably; using the direct path',
      );
      return false;
    }
  }
}
