import {
  Plan,
  Phase,
  Task,
} from '@stage7/shared';
import { logger, httpRequest, interServiceTimeoutMs } from '@stage7/shared';
import {
  CompletedTaskSummary,
  MissionPendingInteraction,
  MissionTaskCheckpoint,
  WorkflowInput,
} from '../types/workflow';
import type { MissionContext } from './MissionOrchestrator';

/** Structured failure codes propagated from the agent runtime. */
export const FAILURE_CODES = {
  REQUEST_TOO_LARGE: 'REQUEST_TOO_LARGE',
  MODEL_EXHAUSTED: 'MODEL_EXHAUSTED',
  TOOL_MISSING: 'TOOL_MISSING',
  CREDENTIAL_REQUIRED: 'CREDENTIAL_REQUIRED',
  OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN',
  TRANSIENT_SERVICE_ERROR: 'TRANSIENT_SERVICE_ERROR',
  UNKNOWN_FAILURE: 'UNKNOWN_FAILURE',
} as const;

/**
 * Extracts a structured failure code from an error, if present.
 * The agent runtime tags errors with `failureCode` and `failureAdaptation`.
 */
export function extractFailureCode(error: unknown): string | undefined {
  if (error instanceof Error) {
    const code = (error as any).failureCode
    if (typeof code === 'string') return code
  }
  const message = error instanceof Error ? error.message : String(error)
  const match = message.match(/\[Failure code: (\w+);/i) || message.match(/\[([A-Z_]+)\]/)
  return match?.[1]
}

export function isFatalServiceError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message || String(error);
  const lower = message.toLowerCase();
  const code = extractFailureCode(error)
  if (code === FAILURE_CODES.MODEL_EXHAUSTED) return true
  if (code === FAILURE_CODES.OUTCOME_UNKNOWN) return true
  if (lower.includes('brain') && (
    lower.includes('exhausted every eligible model')
    || lower.includes('all models unavailable')
    || lower.includes('no eligible model')
  )) {
    return true;
  }
  if (lower.includes('brain') && (lower.includes('econnrefused') || lower.includes('enotfound') || lower.includes('fetch failed') || lower.includes('connection') || lower.includes('unavailable') || lower.includes('timeout') || lower.includes('503') || lower.includes('504'))) {
    return true;
  }
  if ((lower.includes('artifacts') || lower.includes('persist')) && (lower.includes('econnrefused') || lower.includes('enotfound') || lower.includes('fetch failed') || lower.includes('connection') || lower.includes('unavailable') || lower.includes('timeout') || lower.includes('503') || lower.includes('504'))) {
    return true;
  }
  return false;
}

/**
 * Mutable execution state for one mission run, threaded through the
 * state-machine methods (planMission -> executePhase -> checkpoint ->
 * recoverMission). It replaces the closure variables the former single
 * `run` body shared across its nested callbacks.
 */
export interface MissionRunState {
  /** Normalized workflow input, handed to the stage/completed listeners. */
  workflowInput: WorkflowInput;
  /** The adopted plan; undefined until planMission assigns it. */
  plan: Plan | undefined;
  /** User interaction awaiting a response; set when a task interrupts, cleared when consumed. */
  pendingInteraction: MissionPendingInteraction | undefined;
  completedTasks: Map<string, MissionTaskCheckpoint>;
  completedPhases: Set<string>;
  completedTaskSummaries: Map<string, CompletedTaskSummary>;
  outputs: any;
  compensations: Array<{ phaseId: string; action: string }>;
  /** Agent id of the shared mission-executor agent, created by planMission. */
  sharedMissionAgentId: string;
  uncertainActionIssue: string;
  directResponse: boolean;
  directResponseText: string;
  retryTaskId: string | undefined;
}

/**
 * Persistence for one mission run: checkpoints resumable progress through
 * the MissionContext callback and writes the plan, phase/task updates, and
 * interruption state to the artifacts service. Extracted from
 * MissionOrchestrator; every method takes the run's MissionContext (and,
 * where checkpointing, its MissionRunState) explicitly.
 */
export class MissionPersistence {
  /**
   * Persists the current mission checkpoint through the ctx callback
   * (the former saveCheckpoint closure).
   */
  checkpoint(ctx: MissionContext, state: MissionRunState): void {
    ctx.onCheckpoint?.({
      version: 1,
      plan: state.plan!,
      completedTasks: [...state.completedTasks.values()],
      completedPhases: [...state.completedPhases],
      ...(state.pendingInteraction ? { pendingInteraction: state.pendingInteraction } : {}),
    });
  }

  async persistPlan(ctx: MissionContext, plan: Plan): Promise<void> {
    const url = `${ctx.persistenceUrl}/api/artifacts/missions/${ctx.missionId}/plan`;
    const body = JSON.stringify(plan);
    try {
      logger.info({ missionId: ctx.missionId, url, bodyLength: body.length }, 'Persisting plan to artifacts service');
      const res = await httpRequest(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body,
        timeoutMs: interServiceTimeoutMs(),
      });
      const text = await res.text();
      logger.info({ missionId: ctx.missionId, status: res.status, responsePreview: text && text.length > 2000 ? text.slice(0, 2000) : text }, 'Persist plan response');
      if (!res.ok) {
        const err = new Error(`Persist plan failed: ${res.status} ${res.statusText} - ${text}`);
        if (isFatalServiceError(err) || res.status >= 500 || res.status === 503 || res.status === 504 || res.status === 429) {
          throw err;
        }
        logger.error({ missionId: ctx.missionId }, 'Non-fatal persistence failure, continuing');
        return;
      }
    } catch (err) {
      if (isFatalServiceError(err)) throw err;
      logger.error({ missionId: ctx.missionId, err: err instanceof Error ? err.message : String(err) }, 'Error persisting plan to artifacts');
      return;
    }
  }

  async updatePhase(ctx: MissionContext, phaseId: string, update: Partial<Phase>): Promise<void> {
    const url = `${ctx.persistenceUrl}/api/artifacts/missions/${encodeURIComponent(ctx.missionId)}/phases/${encodeURIComponent(phaseId)}`;
    const body = JSON.stringify(update);
    try {
      logger.debug({ missionId: ctx.missionId, phaseId, url, bodyLength: body.length }, 'Updating phase in artifacts service');
      const res = await httpRequest(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body,
        timeoutMs: interServiceTimeoutMs(),
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`Phase persistence failed (${res.status}): ${text.slice(0, 500)}`);
        if (isFatalServiceError(err) || res.status >= 500 || res.status === 503 || res.status === 504) {
          throw err;
        }
        logger.error({ missionId: ctx.missionId, phaseId }, 'Non-fatal phase persistence failure');
        return;
      }
    } catch (err) {
      if (isFatalServiceError(err)) throw err;
      logger.error({ missionId: ctx.missionId, phaseId, err: err instanceof Error ? err.message : String(err) }, 'Error updating phase');
      return;
    }
  }

  async updateTask(ctx: MissionContext, phaseId: string, taskId: string, update: Partial<Task>): Promise<void> {
    const url = `${ctx.persistenceUrl}/api/artifacts/missions/${encodeURIComponent(ctx.missionId)}/tasks/${encodeURIComponent(taskId)}`;
    const body = JSON.stringify({ ...update, phaseId });
    try {
      logger.debug({ missionId: ctx.missionId, phaseId, taskId, url, bodyLength: body.length }, 'Updating task in artifacts service');
      const res = await httpRequest(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body,
        timeoutMs: interServiceTimeoutMs(),
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`Task persistence failed (${res.status}): ${text.slice(0, 500)}`);
        if (isFatalServiceError(err) || res.status >= 500 || res.status === 503 || res.status === 504) {
          throw err;
        }
        logger.error({ missionId: ctx.missionId, phaseId, taskId }, 'Non-fatal task persistence failure');
        return;
      }
    } catch (err) {
      if (isFatalServiceError(err)) throw err;
      logger.error({ missionId: ctx.missionId, phaseId, taskId, err: err instanceof Error ? err.message : String(err) }, 'Error updating task');
      return;
    }
  }

  async persistMissionStateOnInterruption(
    ctx: MissionContext,
    plan: Plan,
    outputs: any,
    pendingInteraction: any,
    startedAt: number,
  ): Promise<void> {
    const url = `${ctx.persistenceUrl}/api/artifacts/missions/${encodeURIComponent(ctx.missionId)}`;
    const state = {
      missionId: ctx.missionId,
      tenantId: ctx.tenantId || '',
      assistantId: ctx.assistantId || '',
      // Owner attribution survives this full-replace write: artifacts stores
      // scoped reads filter on it, and this write lands after the launch-time
      // record that carried it.
      ...(typeof ctx.metadata?.createdBy === 'string' && ctx.metadata.createdBy.trim()
        ? { createdBy: ctx.metadata.createdBy.trim() }
        : {}),
      status: 'awaiting_review',
      controlState: 'running',
      currentStep: 1,
      totalSteps: 1,
      history: [
        {
          step: 0,
          status: 'awaiting_review',
          startedAt,
          completedAt: Date.now(),
        },
      ],
      input: {
        missionId: ctx.missionId,
        tenantId: ctx.tenantId || '',
        assistantId: ctx.assistantId || '',
        prompt: ctx.prompt,
        metadata: ctx.metadata,
        clarificationAnswers: ctx.clarificationAnswers,
        interactionResponse: ctx.interactionResponse,
        userMessages: ctx.userMessages,
      },
      output: {
        plan,
        outputs: {
          ...outputs,
          pendingInteraction,
        },
      },
      startedAt,
      completedAt: Date.now(),
      updatedAt: Date.now(),
    };
    try {
      const res = await httpRequest(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state),
        timeoutMs: interServiceTimeoutMs(),
      });
      if (!res.ok) {
        const text = await res.text();
        logger.warn({ missionId: ctx.missionId, status: res.status, text: text.slice(0, 500) }, 'Failed to persist mission state on interruption');
      }
    } catch (err) {
      logger.warn({ missionId: ctx.missionId, err: err instanceof Error ? err.message : String(err) }, 'Error persisting mission state on interruption');
    }
  }
}
