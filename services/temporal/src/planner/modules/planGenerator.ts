import { Plan, PlanSchema, logger, BRAIN_MODEL_SELECTION_EXHAUSTED, BRAIN_MODEL_SELECTION_RETRY } from '@stage7/shared';
import { randomUUID } from 'crypto';
import { applyDeterministicFixes, allTasks } from './deterministicFixes';
import { validate } from './validation';
import { callBrain, requestFullPlan, type PlannerCompletion, type PlannerValidationReporter } from './brainCaller';
import { planLocusNeedsFullPlan, remediate, requestNarrowReplacement } from './remediationEngine';
import { LocusFailureTracker, locusLabel, truncateForLog, truncateLongStrings, type PlannerProgressReporter } from './plannerProgress';
import { MAX_TRANSIENT_BRAIN_RETRIES, MAX_CONSECUTIVE_EMPTY_PLANNER_COMPLETIONS } from './plannerTypes';
import { TRANSIENT_BRAIN_FAILURE_PATTERNS, isTransientBrainFailure } from './transientFailures';
import { PLANNER_SYSTEM_PROMPT, PLANNER_REMEDIATION_SYSTEM_PROMPT, PLANNER_EXECUTION_POLICY } from './systemPrompts';

export async function generateValidPlan(
  prompt: string,
  context: Record<string, unknown> | undefined,
  missionId: string | undefined,
  complete: PlannerCompletion,
  reportValidation?: PlannerValidationReporter,
  reportProgress?: PlannerProgressReporter,
): Promise<Plan> {
  let attempt = 0;
  const nextAttempt = () => {
    attempt += 1;
    return attempt;
  };
  const transientBrainRetries = 0;
  let consecutiveEmptyCompletions = 0;
  let lastError = '';
  const routingSessionId = missionId ? `${missionId}:planner` : `planner:${randomUUID()}`;
  const tracker = new LocusFailureTracker();

  const noteEmptyCompletion = (): boolean => {
    consecutiveEmptyCompletions += 1;
    lastError = 'Planner returned a completion without content';
    return consecutiveEmptyCompletions > MAX_CONSECUTIVE_EMPTY_PLANNER_COMPLETIONS;
  };
  const emptyCompletionError = () =>
    new Error(
      `Unable to generate a valid mission plan: Brain returned ${consecutiveEmptyCompletions} consecutive empty completions. Last plan validation issue: ${lastError}`,
    );

  const callBrainRequest = async (requestPrompt: string, systemPrompt: string): Promise<string> => {
    return callBrain(requestPrompt, systemPrompt, {
      missionId,
      attempt,
      nextAttempt,
      transientBrainRetries,
      lastError,
      reportProgress,
      MAX_TRANSIENT_BRAIN_RETRIES,
      BRAIN_MODEL_SELECTION_EXHAUSTED,
      BRAIN_MODEL_SELECTION_RETRY,
      PLANNER_EXECUTION_POLICY,
      complete,
      routingSessionId,
    });
  };

  const fullPlan = await requestFullPlan({
    prompt,
    context,
    missionId,
    complete,
    reportProgress,
    nextAttempt,
    transientBrainRetries,
    consecutiveEmptyCompletions,
    lastError,
    routingSessionId,
    PLANNER_SYSTEM_PROMPT,
    MAX_CONSECUTIVE_EMPTY_PLANNER_COMPLETIONS,
    noteEmptyCompletion,
    emptyCompletionError,
    callBrain: callBrainRequest,
    reportValidation,
    attempt,
    getAttempt: () => attempt,
  });

  const plan = applyDeterministicFixes(fullPlan, prompt);
  logger.info({ missionId, missionGoal: prompt.slice(0, 50), phases: Array.isArray((plan as any).phases) ? (plan as any).phases.length : 0, attempt }, 'Plan generated');
  let currentPlan = plan;
  while (true) {
    const fixed = applyDeterministicFixes(currentPlan, prompt);
    currentPlan = fixed;
    const issues = validate(currentPlan, prompt);
    if (issues.length === 0) {
      return PlanSchema.parse(currentPlan);
    }
    await reportValidation?.(issues.map((issue) => issue.message).join('\n'));
    logger.warn({ missionId, attempt, issueCount: issues.length }, 'Planner plan needs remediation');
    await reportProgress?.({ attempt, status: 'rejected', reason: issues.map((issue) => issue.message).join('\n'), transient: false });
    const result = await remediate(currentPlan, issues, {
      tracker,
      callBrain: callBrainRequest,
      reportValidation,
      reportProgress,
      missionId,
      attempt,
      PLANNER_REMEDIATION_SYSTEM_PROMPT,
      truncateLongStrings,
      locusLabel,
      allTasks,
      planLocusNeedsFullPlan,
      requestNarrowReplacement,
      truncateForLog,
      getLastError: () => lastError,
      setLastError: (value: string) => {
        lastError = value;
      },
      noteEmptyCompletion,
      emptyCompletionError,
      getAttempt: () => attempt,
    });
    currentPlan = result.plan;
  }
}
