import { logger, sanitizeAgentMessage } from '@stage7/shared';
import { WorkflowInput, WorkflowResult } from '../../../types/workflow';
import { MissionStarterDeps } from './deps';

export async function persistRunningState(deps: MissionStarterDeps, input: WorkflowInput): Promise<void> {
  const { missionPersistence } = deps;
  const existing = await missionPersistence.getPersistedMissionControlRecord(input.missionId).catch(() => null);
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
  await missionPersistence.persistMissionState({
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

export async function persistFinalState(
  deps: MissionStarterDeps,
  input: WorkflowInput,
  result: WorkflowResult,
  startTime: number,
): Promise<void> {
  const { missionPersistence } = deps;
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
  await missionPersistence.persistMissionState({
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

/**
 * Persists a stop that is NOT a mission failure: the mission stays resumable (status
 * `incomplete`) so it can continue from its saved progress once the transient cause is
 * gone. Used for every failure except LLM exhaustion.
 */
export async function recordRecoverableStop(
  deps: MissionStarterDeps,
  input: WorkflowInput,
  workflowId: string,
  error: string,
  startTime: number,
): Promise<void> {
  const { missionPersistence, eventBroadcaster } = deps;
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

export async function isMissionPendingDeletion(deps: MissionStarterDeps, missionId: string): Promise<boolean> {
  try {
    const record = await deps.missionPersistence.getPersistedMissionControlRecord(missionId);
    return record?.pendingDeletion === true;
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'Failed to read mission deletion flag');
    return false;
  }
}

export async function deleteMissionArtifacts(deps: MissionStarterDeps, missionId: string): Promise<void> {
  const persistenceUrl = process.env.ARTIFACTS_URL;
  if (!persistenceUrl) return;
  try {
    const response = await deps.httpRequest(`${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}`, {
      method: 'DELETE',
      timeoutMs: deps.interServiceTimeoutMs(),
    });
    if (!response.ok && response.status !== 404) {
      const details = (await response.text()).slice(0, 500);
      logger.warn({ missionId, status: response.status, details }, 'Failed to delete mission artifacts');
    }
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'Failed to delete mission artifacts');
  }
}
