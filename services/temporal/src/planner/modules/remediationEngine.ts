import { Plan, PlanSchema, Task, logger } from '@stage7/shared';
import { parsePlanJson } from '../planJson';
import { classifyFieldIssues, plannerFieldRepairPrompt } from './coercion';
import { allTasks as allTasksDefault } from './deterministicFixes';
import { setValueAtPath } from './pathUtils';
import {
  LocusFailureTracker,
  locusLabel as locusLabelDefault,
  truncateForLog as truncateForLogDefault,
  truncateLongStrings as truncateLongStringsDefault,
} from './plannerProgress';
import type { PlannerProgressReporter } from './plannerProgress';
import { MAX_CONSECUTIVE_EMPTY_PLANNER_COMPLETIONS, PlannerIssue, PlannerLocus } from './plannerTypes';
import { PLANNER_REMEDIATION_SYSTEM_PROMPT as PLANNER_REMEDIATION_SYSTEM_PROMPT_DEFAULT } from './systemPrompts';
import type { PlannerValidationReporter } from './brainCaller';

export interface RequestNarrowReplacementContext {
  buildPrompt: () => string;
  apply: (value: unknown) => Plan | undefined;
  locusName: string;
  priorFailure: { count: number; lastSummary: string };
  tracker: LocusFailureTracker;
  callBrain: any;
  reportValidation?: PlannerValidationReporter;
  reportProgress?: PlannerProgressReporter;
  missionId: string | undefined;
  attempt: number;
  lastError: string;
  PLANNER_REMEDIATION_SYSTEM_PROMPT: string;
  truncateForLog: any;
  getAttempt?: () => number;
  getLastError?: () => string;
  setLastError?: (value: string) => void;
  noteEmptyCompletion?: () => boolean;
  emptyCompletionError?: () => Error;
}

export interface RemediateContext {
  tracker: LocusFailureTracker;
  callBrain: any;
  reportValidation?: PlannerValidationReporter;
  reportProgress?: PlannerProgressReporter;
  missionId: string | undefined;
  attempt: number;
  PLANNER_REMEDIATION_SYSTEM_PROMPT?: string;
  truncateLongStrings?: any;
  locusLabel?: any;
  allTasks?: any;
  planLocusNeedsFullPlan?: any;
  requestNarrowReplacement?: any;
  truncateForLog?: any;
  lastError?: string;
  getAttempt?: () => number;
  getLastError?: () => string;
  setLastError?: (value: string) => void;
  noteEmptyCompletion?: () => boolean;
  emptyCompletionError?: () => Error;
}

export function buildTaskPrompt(
  plan: Plan,
  locus: { kind: 'task'; taskId: string },
  locusIssues: PlannerIssue[],
  options?: { truncateLongStrings?: any; allTasks?: any },
): string {
  const truncateFn = options?.truncateLongStrings ?? truncateLongStringsDefault;
  const allTasksFn = options?.allTasks ?? allTasksDefault;
  const task = allTasksFn(plan).find((candidate: Task) => candidate.id === locus.taskId);
  const others = allTasksFn(plan)
    .filter((candidate: Task) => candidate.id !== locus.taskId)
    .map((candidate: Task) => `${candidate.id} (phase task) — ${candidate.title}`)
    .join('\n');
  return [
    `Correct only this task so it is valid. Return only the corrected task object as JSON with the same id "${locus.taskId}", no prose or Markdown fences.`,
    `Issues to fix:\n${locusIssues.map((issue) => `- ${issue.message}`).join('\n')}`,
    `Other tasks you may depend on (id — title):\n${others || '(none)'}`,
    `Current task:\n${JSON.stringify(truncateFn(task))}`,
  ].join('\n');
}

export function buildPhasePrompt(
  plan: Plan,
  locus: { kind: 'phase'; phaseId: string },
  locusIssues: PlannerIssue[],
  options?: { truncateLongStrings?: any },
): string {
  const truncateFn = options?.truncateLongStrings ?? truncateLongStringsDefault;
  const phase = (plan.phases as any[]).find((candidate) => candidate.id === locus.phaseId);
  const { tasks: _tasks, ...phaseFields } = phase ?? {};
  return [
    `Correct only this phase's own fields (not its tasks). Return only the corrected phase fields as a JSON object, no prose or Markdown fences.`,
    `Issues to fix:\n${locusIssues.map((issue) => `- ${issue.message}`).join('\n')}`,
    `Current phase fields:\n${JSON.stringify(truncateFn(phaseFields))}`,
  ].join('\n');
}

// A plan-level locus can mean either a small field fix (summary/duration/cost) or a plan that
// is missing required structure (e.g. no phases). The narrow field prompt cannot restore
// structure, so fall back to requesting a complete corrected plan in that case.
export function planLocusNeedsFullPlan(plan: Plan, locusIssues: PlannerIssue[]): boolean {
  return locusIssues.some((issue) => issue.path[0] === 'phases' || issue.path[0] === 'tasks')
    || !Array.isArray((plan as any).phases);
}

function resolvePlanLocusNeedsFullPlan(fn: any, plan: Plan, locusIssues: PlannerIssue[]): boolean {
  if (fn.length >= 2) return Boolean(fn(plan, locusIssues));
  return Boolean(fn(locusIssues));
}

export function buildPlanPrompt(
  plan: Plan,
  locusIssues: PlannerIssue[],
  options?: { truncateLongStrings?: any; planLocusNeedsFullPlan?: any },
): string {
  const truncateFn = options?.truncateLongStrings ?? truncateLongStringsDefault;
  const needsFullPlan = options?.planLocusNeedsFullPlan
    ? resolvePlanLocusNeedsFullPlan(options.planLocusNeedsFullPlan, plan, locusIssues)
    : planLocusNeedsFullPlan(plan, locusIssues);
  return needsFullPlan
    ? [
        `The plan is missing required structure. Return the complete corrected plan as one JSON object with summary, estimatedDuration, estimatedCost, requiresClarification, clarificationQuestions, and a non-empty phases array, no prose or Markdown fences.`,
        `Issues to fix:\n${locusIssues.map((issue) => `- ${issue.message}`).join('\n')}`,
        `Current plan:\n${JSON.stringify(truncateFn(plan))}`,
      ].join('\n')
    : [
        `Correct only the plan-level fields (summary, estimatedDuration, estimatedCost). Return only a small JSON object with the corrected fields, no prose or Markdown fences.`,
        `Issues to fix:\n${locusIssues.map((issue) => `- ${issue.message}`).join('\n')}`,
        `Current values:\n${JSON.stringify({ summary: (plan as any).summary, estimatedDuration: (plan as any).estimatedDuration, estimatedCost: (plan as any).estimatedCost })}`,
      ].join('\n');
}

/**
 * One focused remediation round: for each locus (or a single narrow field repair) make one
 * Brain request that returns only the corrected value, validate the reply, and splice it in.
 * Independent task/phase groups run concurrently; results are spliced sequentially by id.
 */
export async function remediate(
  plan: Plan,
  issues: PlannerIssue[],
  context: RemediateContext,
): Promise<{ plan: Plan; summary: string }> {
  const truncateFn = context.truncateLongStrings ?? truncateLongStringsDefault;
  const allTasksFn = context.allTasks ?? allTasksDefault;
  const locusLabelFn = context.locusLabel ?? locusLabelDefault;
  const getFailures = (locus: PlannerLocus) => context.tracker?.get(locus) ?? { count: 0, lastSummary: '' };

  const invokeNarrowReplacement = async (replacement: {
    buildPrompt: () => string;
    apply: (value: unknown) => Plan | undefined;
    locusName: string;
    priorFailure: { count: number; lastSummary: string };
  }): Promise<string> => {
    const requestNarrow = context.requestNarrowReplacement ?? requestNarrowReplacement;
    if (requestNarrow !== requestNarrowReplacement && requestNarrow.length >= 2) {
      return requestNarrow(replacement.buildPrompt, replacement.apply, replacement.locusName, replacement.priorFailure);
    }
    const narrowContext: RequestNarrowReplacementContext = {
      buildPrompt: replacement.buildPrompt,
      apply: replacement.apply,
      locusName: replacement.locusName,
      priorFailure: replacement.priorFailure,
      tracker: context.tracker,
      callBrain: context.callBrain,
      reportValidation: context.reportValidation,
      reportProgress: context.reportProgress,
      missionId: context.missionId,
      attempt: context.getAttempt?.() ?? context.attempt,
      lastError: context.getLastError?.() ?? context.lastError ?? '',
      PLANNER_REMEDIATION_SYSTEM_PROMPT: context.PLANNER_REMEDIATION_SYSTEM_PROMPT ?? PLANNER_REMEDIATION_SYSTEM_PROMPT_DEFAULT,
      truncateForLog: context.truncateForLog ?? truncateForLogDefault,
      getAttempt: context.getAttempt,
      getLastError: context.getLastError,
      setLastError: context.setLastError,
      noteEmptyCompletion: context.noteEmptyCompletion,
      emptyCompletionError: context.emptyCompletionError,
    };
    return requestNarrow(narrowContext);
  };

  const schema = PlanSchema.safeParse(plan);
  // Narrowest form: exactly one scalar field at fault.
  if (issues.length === 1 && !schema.success) {
    const { fieldRepair } = classifyFieldIssues(schema.error.issues as any, plan);
    if (fieldRepair) {
      const pathLabel = fieldRepair.path.map(String).join('.');
      const failures = getFailures({ kind: 'plan' });
      const summary = await invokeNarrowReplacement({
        buildPrompt: () => plannerFieldRepairPrompt(fieldRepair),
        apply: (value) => {
          setValueAtPath(plan, fieldRepair.path, value);
          return plan;
        },
        locusName: pathLabel,
        priorFailure: failures,
      });
      return { plan, summary };
    }
  }

  const grouped = new Map<string, { locus: PlannerLocus; issues: PlannerIssue[] }>();
  for (const issue of issues) {
    const key = LocusFailureTracker.key(issue.locus);
    const existing = grouped.get(key);
    if (existing) existing.issues.push(issue);
    else grouped.set(key, { locus: issue.locus, issues: [issue] });
  }

  const groups = [...grouped.values()];
  const results = await Promise.all(groups.map(async (group) => {
    const failures = getFailures(group.locus);
    if (group.locus.kind === 'task') {
      const summary = await invokeNarrowReplacement({
        buildPrompt: () => buildTaskPrompt(plan, group.locus as { kind: 'task'; taskId: string }, group.issues, {
          truncateLongStrings: truncateFn,
          allTasks: allTasksFn,
        }),
        apply: (value) => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
          const candidate = value as Task;
          if (candidate.id !== (group.locus as { kind: 'task'; taskId: string }).taskId) return undefined;
          const targetPhase = (plan.phases as any[]).find((phase) => phase.tasks.some((task: Task) => task.id === candidate.id));
          if (!targetPhase) return undefined;
          targetPhase.tasks = targetPhase.tasks.map((task: Task) => (task.id === candidate.id ? candidate : task));
          return plan;
        },
        locusName: locusLabelFn(group.locus),
        priorFailure: failures,
      });
      return { locus: group.locus, summary };
    }
    if (group.locus.kind === 'phase') {
      const summary = await invokeNarrowReplacement({
        buildPrompt: () => buildPhasePrompt(plan, group.locus as { kind: 'phase'; phaseId: string }, group.issues, {
          truncateLongStrings: truncateFn,
        }),
        apply: (value) => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
          const phase = (plan.phases as any[]).find((candidate) => candidate.id === (group.locus as { kind: 'phase'; phaseId: string }).phaseId);
          if (!phase) return undefined;
          const { tasks: _ignored, ...fields } = value as any;
          Object.assign(phase, fields);
          return plan;
        },
        locusName: locusLabelFn(group.locus),
        priorFailure: failures,
      });
      return { locus: group.locus, summary };
    }
    const summary = await invokeNarrowReplacement({
      buildPrompt: () => buildPlanPrompt(plan, group.issues, {
        truncateLongStrings: truncateFn,
        planLocusNeedsFullPlan: context.planLocusNeedsFullPlan,
      }),
      apply: (value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
        Object.assign(plan, value);
        return plan;
      },
      locusName: locusLabelFn(group.locus),
      priorFailure: failures,
    });
    return { locus: group.locus, summary };
  }));

  const summary = results.map((result) => result.summary).join('; ');
  return { plan, summary };
}

/**
 * Re-asks one narrow request until the Brain returns a parseable value the apply step accepts,
 * counting empty replies against the shared limit. On a reply that leaves the same issue in
 * place, the next ask for this locus includes the previous failed answer and a demand for a
 * materially different fix. There is no cap.
 */
export async function requestNarrowReplacement(context: RequestNarrowReplacementContext): Promise<string> {
  const { buildPrompt, apply, locusName, tracker, callBrain, reportValidation, reportProgress, missionId } = context;
  const priorFailure = context.priorFailure ?? { count: 0, lastSummary: '' };
  const truncateFn = context.truncateForLog ?? truncateForLogDefault;
  const systemPrompt = context.PLANNER_REMEDIATION_SYSTEM_PROMPT ?? PLANNER_REMEDIATION_SYSTEM_PROMPT_DEFAULT;
  const currentAttempt = () => context.getAttempt?.() ?? context.attempt ?? 0;
  let lastError = context.getLastError?.() ?? context.lastError ?? '';
  const updateLastError = (value: string) => {
    lastError = value;
    context.setLastError?.(value);
  };
  let consecutiveEmptyCompletions = 0;
  const locus = locusFromName(locusName);
  let lastAnswerSummary: string;
  while (true) {
    const basePrompt = buildPrompt();
    const variation = priorFailure.count > 0
      ? `\n\nA previous attempt to fix ${locusName} did not resolve the issue. Previous answer summary: ${truncateFn(priorFailure.lastSummary)}. Produce a materially different fix.`
      : '';
    const content = await callBrain(`${basePrompt}${variation}`, systemPrompt);
    if (typeof content !== 'string' || content.trim().length === 0) {
      const emptyHandled = await handleEmptyCompletion(context, {
        lastError,
        consecutiveEmptyCompletions,
        currentAttempt,
        locusName,
        reportValidation,
        reportProgress,
        setLastError: (value: string) => { lastError = value; },
      });
      lastError = emptyHandled.lastError;
      consecutiveEmptyCompletions = emptyHandled.consecutiveEmptyCompletions;
      continue;
    }
    consecutiveEmptyCompletions = 0;
    let parsed: ReturnType<typeof parsePlanJson>;
    try {
      parsed = parsePlanJson(content);
    } catch (error) {
      updateLastError(`Planner remediation for ${locusName} did not return JSON: ${error instanceof Error ? error.message : String(error)}`);
      await reportValidation?.(lastError);
      await reportProgress?.({ attempt: currentAttempt(), status: 'retrying', reason: lastError, transient: false, locus: locusName });
      continue;
    }
    const applied = apply(parsed.value);
    if (applied === undefined) {
      updateLastError(`Planner remediation for ${locusName} returned an unusable value; re-asking`);
      await reportValidation?.(lastError);
      await reportProgress?.({ attempt: currentAttempt(), status: 'rejected', reason: lastError, transient: false, locus: locusName });
      continue;
    }
    // Did this answer actually change anything for this locus?
    tracker?.recordSuccess(locus);
    lastAnswerSummary = truncateFn(parsed.value);
    logger.info({ missionId, attempt: currentAttempt(), locus: locusName }, 'Applied planner remediation');
    return lastAnswerSummary;
  }
}

/** Maps a human locus label ("task <id>", "phase <id>") to its structured locus. */
function locusFromName(locusName: string): PlannerLocus {
  return locusName.startsWith('task ')
    ? { kind: 'task', taskId: locusName.slice('task '.length) }
    : locusName.startsWith('phase ')
      ? { kind: 'phase', phaseId: locusName.slice('phase '.length) }
      : { kind: 'plan' };
}

/**
 * Handles an empty Brain completion: counts it against the shared empty-completion
 * limit, throws when exceeded, otherwise reports retrying and returns the updated state.
 */
async function handleEmptyCompletion(
  context: RequestNarrowReplacementContext,
  state: {
    lastError: string;
    consecutiveEmptyCompletions: number;
    currentAttempt: () => number;
    locusName: string;
    reportValidation?: (error: string) => Promise<void>;
    reportProgress?: (progress: any) => Promise<void>;
    setLastError: (value: string) => void;
  },
): Promise<{ lastError: string; consecutiveEmptyCompletions: number }> {
  let { lastError, consecutiveEmptyCompletions } = state;
  let exceeded: boolean;
  if (context.noteEmptyCompletion) {
    exceeded = context.noteEmptyCompletion();
    const sharedLastError = context.getLastError?.();
    if (sharedLastError !== undefined) lastError = sharedLastError;
    else if (!lastError) lastError = 'Planner returned a completion without content';
  } else {
    consecutiveEmptyCompletions += 1;
    lastError = 'Planner returned a completion without content';
    exceeded = consecutiveEmptyCompletions > MAX_CONSECUTIVE_EMPTY_PLANNER_COMPLETIONS;
  }
  state.setLastError(lastError);
  await state.reportValidation?.(lastError);
  if (exceeded) {
    throw context.emptyCompletionError
      ? context.emptyCompletionError()
      : new Error(
          `Unable to generate a valid mission plan: Brain returned ${consecutiveEmptyCompletions} consecutive empty completions. Last plan validation issue: ${lastError}`,
        );
  }
  await state.reportProgress?.({
    attempt: state.currentAttempt(),
    status: 'retrying',
    reason: lastError,
    transient: true,
    locus: state.locusName,
  });
  return { lastError, consecutiveEmptyCompletions };
}
