import { Plan, logger } from '@stage7/shared';
import { parsePlanJson } from '../planJson';
import { isTransientBrainFailure } from './transientFailures';
import type { PlannerProgressReporter } from './plannerProgress';

export type { PlannerProgressReporter };

export interface PlannerCompletionRequest {
  prompt: string;
  systemPrompt: string;
  maxTokens: number;
  temperature: number;
  missionId?: string;
  routingSessionId?: string;
  attempt: number;
}

export type PlannerCompletion = (request: PlannerCompletionRequest) => Promise<string>;
export type PlannerValidationReporter = (reason: string) => Promise<void>;

/**
 * A single Brain completion call with the shared transient-failure handling and the terminal
 * Brain-exhaustion / routing-stalled handling. Returns the raw string content (which may be
 * empty); callers decide whether an empty or malformed reply is re-asked.
 */
export async function callBrain(
  requestPrompt: string,
  systemPrompt: string,
  context: {
    missionId?: string;
    attempt: number;
    nextAttempt: () => number;
    transientBrainRetries: number;
    lastError: string;
    reportProgress?: PlannerProgressReporter;
    MAX_TRANSIENT_BRAIN_RETRIES: number;
    BRAIN_MODEL_SELECTION_EXHAUSTED: string;
    BRAIN_MODEL_SELECTION_RETRY: string;
    PLANNER_EXECUTION_POLICY: any;
    complete: PlannerCompletion;
    routingSessionId?: string;
  },
): Promise<string> {
  const { missionId, nextAttempt, reportProgress, complete } = context;
  let transientBrainRetries = context.transientBrainRetries;
  let requestAttempt: number;
  while (true) {
    requestAttempt = nextAttempt();
    let content: string;
    try {
      content = await complete({
        prompt: requestPrompt,
        systemPrompt,
        maxTokens: context.PLANNER_EXECUTION_POLICY.maxCompletionTokensPerCall,
        temperature: 0.3,
        missionId,
        routingSessionId: context.routingSessionId,
        attempt: requestAttempt,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes(context.BRAIN_MODEL_SELECTION_EXHAUSTED)) {
        throw new Error(
          `Unable to generate a valid mission plan because Brain exhausted every eligible model. Last plan validation issue: ${context.lastError || 'none; no model produced a plan'}. Brain: ${message}`,
          { cause: error },
        );
      }
      if (message.includes(context.BRAIN_MODEL_SELECTION_RETRY)) {
        throw new Error(
          `Unable to generate a valid mission plan because Brain routing did not complete within the current planner task. No new planner task was started, to avoid repeating the same failed routing strategy. Brain: ${message}`,
          { cause: error },
        );
      }
      if (isTransientBrainFailure(message)) {
        transientBrainRetries += 1;
        if (transientBrainRetries > context.MAX_TRANSIENT_BRAIN_RETRIES) {
          throw new Error(
            `Unable to generate a valid mission plan after ${context.MAX_TRANSIENT_BRAIN_RETRIES} transient Brain retries. Last error: ${message}`,
            { cause: error },
          );
        }
        logger.warn({ missionId, attempt: requestAttempt, reason: message }, 'Planner Brain request failed transiently; retrying with another eligible model');
        await reportProgress?.({ attempt: requestAttempt, status: 'retrying', reason: message, transient: true });
        continue;
      }
      throw new Error(`Planner Agent request failed on attempt ${requestAttempt}: ${message}`, { cause: error });
    }
    return typeof content === 'string' ? content : '';
  }
}

/** The one and only full-plan Brain call (initial generation). */
export async function requestFullPlan(context: {
  prompt: string;
  context: Record<string, unknown> | undefined;
  missionId: string | undefined;
  complete: PlannerCompletion;
  reportProgress?: PlannerProgressReporter;
  nextAttempt: () => number;
  transientBrainRetries: number;
  consecutiveEmptyCompletions: number;
  lastError: string;
  routingSessionId: string;
  PLANNER_SYSTEM_PROMPT: string;
  MAX_CONSECUTIVE_EMPTY_PLANNER_COMPLETIONS: number;
  noteEmptyCompletion: () => boolean;
  emptyCompletionError: () => Error;
  callBrain: any;
  reportValidation?: PlannerValidationReporter;
  attempt?: number;
  getAttempt?: () => number;
}): Promise<Plan> {
  const { prompt, missionId, reportProgress, reportValidation } = context;
  let lastError: string;
  const currentAttempt = () => context.getAttempt?.() ?? context.attempt ?? 0;
  const fullPrompt = `Create a plan to achieve this goal: ${prompt}\n\nCONTEXT: ${JSON.stringify(context.context || {})}`;
  while (true) {
    const content = await context.callBrain(fullPrompt, context.PLANNER_SYSTEM_PROMPT);
    if (typeof content !== 'string' || content.trim().length === 0) {
      const exceeded = context.noteEmptyCompletion();
      lastError = 'Planner returned a completion without content';
      await reportValidation?.(lastError);
      if (exceeded) throw context.emptyCompletionError();
      logger.warn({ missionId, attempt: currentAttempt() }, 'Planner completion was empty; requesting the plan again');
      await reportProgress?.({ attempt: currentAttempt(), status: 'retrying', reason: lastError, transient: true });
      continue;
    }
    let parsed: ReturnType<typeof parsePlanJson>;
    try {
      parsed = parsePlanJson(content);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      await reportValidation?.(lastError);
      logger.warn({ missionId, attempt: currentAttempt(), reason: lastError }, 'Planner response was not parseable plan JSON; requesting the plan again');
      await reportProgress?.({ attempt: currentAttempt(), status: 'retrying', reason: lastError, transient: false });
      continue;
    }
    if (parsed.repaired) {
      logger.info({ missionId, attempt: currentAttempt(), repairs: parsed.repairs }, 'Repaired structurally invalid planner JSON');
    }
    if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      lastError = 'Planner response did not contain a JSON plan object';
      await reportValidation?.(lastError);
      await reportProgress?.({ attempt: currentAttempt(), status: 'retrying', reason: lastError, transient: false });
      continue;
    }
    return parsed.value as Plan;
  }
}
