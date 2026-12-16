import {
  BRAIN_MODEL_SELECTION_EXHAUSTED,
  BRAIN_MODEL_SELECTION_RETRY,
  BRAIN_ROUTING_SESSION_CONTEXT_KEY,
  Plan,
  Phase,
  Task,
  logger,
  sanitizeAgentMessage,
  sanitizeAgentMessageList,
} from '@stage7/shared';
import { z } from 'zod';
import { missionTaskDependencyIssues } from '../../planner/MissionPlanner';
import type { AgentApi } from '../AgentApi';
import type { BrainClient } from '../../brain/BrainClient';
import type { CompletedTaskSummary } from '../../types/workflow';
import {
  MAX_PHASE_REVIEW_ATTEMPTS,
  type AppliedPhaseReview,
  type MissionPhaseReview,
  type PromptTaskRequest,
  type TaskExecutionResult,
} from './agentTypes';
import {
  PHASE_REVIEW_EXECUTION_POLICY,
  PHASE_REVIEW_SYSTEM_PROMPT,
} from './systemPrompts';

export interface PhaseReviewContext {
  missionId: string;
  tenantId?: string;
  broadcast?: (event: { type: string; missionId: string; timestamp: number; data?: unknown }) => Promise<void>;
  agentToolPolicies?: Map<string, unknown>;
  entityId?: string;
  assistantId?: string;
  createdBy?: string;
  missionRetryCount?: number;
  agentApi?: AgentApi;
  brainClient?: BrainClient;
  getOrCreateAgent: (agentRole: string, systemPrompt: string) => Promise<string>;
  emitMonologue: (params: {
    agentRole: string;
    thought: string;
    text?: string;
    taskId?: string;
    phaseId?: string;
    kind?: string;
    data?: Record<string, unknown>;
  }) => Promise<void>;
  reportBrainComplaint: (requestId: string | undefined, reason: string) => Promise<void>;
  taskAgentMap?: Map<string, string>;
  executePromptTask?: (agentId: string, request: PromptTaskRequest) => Promise<TaskExecutionResult>;
}

export function applyPhaseReview(
  plan: Plan,
  phaseId: string,
  review: MissionPhaseReview,
): AppliedPhaseReview {
  const phase = plan.phases.find((candidate) => candidate.id === phaseId);
  if (!phase) throw new Error(`Cannot amend missing mission phase ${phaseId}`);
  if (review.satisfied) return { plan, phase, satisfied: true, gaps: review.gaps };

  const followUpTask = review.followUpTask;
  if (!followUpTask) {
    return { plan, phase, satisfied: false, gaps: review.gaps };
  }

  const normalize = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();
  const expectedArtifacts = (artifacts: string[] | undefined) => (artifacts || []).map(normalize).sort();
  const repeatedTask = phase.tasks.find((task) =>
    normalize(task.title) === normalize(followUpTask.title)
    && normalize(task.description) === normalize(followUpTask.description)
    && JSON.stringify(expectedArtifacts(task.expectedArtifacts))
      === JSON.stringify(expectedArtifacts(followUpTask.expectedArtifacts))
    && JSON.stringify(task.requiredActions || []) === JSON.stringify(followUpTask.requiredActions || []),
  );
  if (repeatedTask) {
    return {
      plan,
      phase,
      satisfied: false,
      gaps: [...review.gaps, `Reviewer repeated existing task "${repeatedTask.title}"; no new task was added.`],
    };
  }

  const existingTaskIds = new Set(plan.phases.flatMap((entry) => entry.tasks.map((task) => task.id)));
  let amendmentIndex = 1;
  let taskId = `${phase.id}-amendment-${amendmentIndex}`;
  while (existingTaskIds.has(taskId)) {
    amendmentIndex++;
    taskId = `${phase.id}-amendment-${amendmentIndex}`;
  }
  const dependencies = phase.tasks.map((task) => task.id);
  const completedSideEffectActions = new Set(
    phase.tasks
      .filter((task) => task.status === 'completed')
      .flatMap((task) => (task.requiredActions || [])
      .filter((action) => action.outcome === 'success' && action.toolId.toLowerCase() !== '__list_tools')
      .map((action) => action.toolId.toLowerCase())),
  );
  const repeatedSideEffect = followUpTask.requiredActions?.find((action) =>
    action.outcome === 'success'
    && action.toolId.toLowerCase() !== '__list_tools'
    && completedSideEffectActions.has(action.toolId.toLowerCase()),
  );
  if (repeatedSideEffect) {
    return {
      plan,
      phase,
      satisfied: false,
      gaps: [
        ...review.gaps,
        `Reviewer proposed repeating successful side-effect action "${repeatedSideEffect.toolId}"; no new task was added.`,
      ],
    };
  }

  const dependencyInstructions = phase.tasks.map((task) => {
    const evidenceNames = [...new Set([
      ...(task.expectedArtifacts || []),
      ...task.artifacts.map((artifact) => artifact.name),
    ])];
    const evidence = evidenceNames.length > 0 ? `, including ${evidenceNames.join(', ')}` : '';
    return `Use the outputs produced by task ${task.id}${evidence}`;
  });
  const amendment: Task = {
    id: taskId,
    ...followUpTask,
    systemPrompt: `${followUpTask.systemPrompt.trim()}\n\n${dependencyInstructions.join('. ')} as authoritative phase context, and do not repeat completed work. Stay within the stated mission and phase goals: do not invent unrelated work or create design/specification documents or substitute artifacts unless explicitly requested as deliverables.`,
    requiredActions: [],
    dependsOnTaskIds: dependencies,
    status: 'pending',
    artifacts: [],
  };
  const allTaskIds = new Set(
    [...plan.phases.flatMap((entry) => entry.tasks.map((task) => task.id)), taskId]
      .map((existingTaskId) => existingTaskId.toLowerCase()),
  );
  const taskPath = `phase follow-up "${amendment.title}"`;
  const contractIssues = missionTaskDependencyIssues(amendment, allTaskIds, taskPath);
  if (contractIssues.length > 0) {
    throw new Error(`Phase reviewer proposed an invalid follow-up task: ${contractIssues.join('; ')}`);
  }
  const amendedPhase: Phase = { ...phase, tasks: [...phase.tasks, amendment] };
  const amendedPlan: Plan = {
    ...plan,
    phases: plan.phases.map((entry) => entry.id === phaseId ? amendedPhase : entry),
  };
  return { plan: amendedPlan, phase: amendedPhase, satisfied: false, gaps: review.gaps, amendment };
}

export async function reviewPhase(
  missionGoal: string,
  plan: Plan,
  phase: Phase,
  completedTaskSummaries: CompletedTaskSummary[],
  reviewIndex: number,
  context: PhaseReviewContext,
): Promise<MissionPhaseReview> {
  const retryScope = context.missionRetryCount && context.missionRetryCount > 0 ? `:retry-${context.missionRetryCount}` : '';
  const routingSessionId = `${context.missionId}:phase-review:${phase.id}:${reviewIndex}${retryScope}`;
  const agentId = await context.getOrCreateAgent('phase-reviewer', PHASE_REVIEW_SYSTEM_PROMPT);
  const executePromptTask: (promptAgentId: string, request: PromptTaskRequest) => Promise<TaskExecutionResult> =
    context.executePromptTask ?? (async (_promptAgentId, request) => {
      if (!context.brainClient) {
        throw new Error('Phase review requires executePromptTask or brainClient in context');
      }
      const result = await context.brainClient.complete({
        prompt: request.prompt,
        systemPrompt: PHASE_REVIEW_SYSTEM_PROMPT,
        schema: z.unknown(),
        mode: 'review',
        requirements: {
          routingSessionId: typeof request.context?.[BRAIN_ROUTING_SESSION_CONTEXT_KEY] === 'string'
            ? request.context[BRAIN_ROUTING_SESSION_CONTEXT_KEY]
            : routingSessionId,
          missionId: context.missionId,
          attempt: typeof request.context?.reviewAttempt === 'number' ? request.context.reviewAttempt : 1,
          maxTokens: PHASE_REVIEW_EXECUTION_POLICY.maxCompletionTokensPerCall,
          ...(context.createdBy ? { userId: context.createdBy } : {}),
        },
      });
      return {
        output: typeof result.value === 'string' ? result.value : JSON.stringify(result.value) ?? '',
        artifacts: [],
        tokensUsed: result.tokensUsed ?? 0,
        requestId: result.requestId,
        model: result.model,
      };
    });
  const reviewContext = JSON.stringify({
    missionGoal,
    planSummary: plan.summary,
    phase: { id: phase.id, name: phase.name, goal: phase.goal },
    tasks: phase.tasks.map(({ id, title, description, expectedArtifacts, requiredActions, requiresExternalAction }) => ({
      id,
      title,
      description,
      expectedArtifacts,
      requiredActions: (requiredActions || []).filter((action) => action.toolId !== '__external_action__'),
      requiresExternalAction: requiresExternalAction
        || (requiredActions || []).some((action) => action.toolId === '__external_action__'),
    })),
    completedTaskSummaries: completedTaskSummaries.map((summary) => ({
      taskId: summary.taskId,
      output: summary.output.slice(0, 1_200),
      artifactNames: summary.artifactNames,
      artifacts: (summary.artifacts || []).map((a: any) => ({ name: a.name, type: a.type, content: (a.content || '').split(/\n\s*\n/)[0].split(/\s+/).slice(0, 100).join(' ') })),
      requiredActions: (summary.requiredActions || []).filter((action) => action.toolId !== '__external_action__'),
      requiresExternalAction: summary.requiresExternalAction
        || (summary.requiredActions || []).some((action) => action.toolId === '__external_action__'),
    })),
  });
  let previousResponse = '';
  let validationIssue = '';

  for (let attempt = 1; attempt <= MAX_PHASE_REVIEW_ATTEMPTS; attempt++) {
    const repair = attempt === 1
      ? ''
      : `\n\nYour previous review was rejected: ${validationIssue}\nPrevious response: ${previousResponse.slice(0, 2_000)}\nReturn exactly one JSON object with either {"satisfied":true,"gaps":[],"followUpTask":null} or {"satisfied":false,"gaps":["concrete gap"],"followUpTask":{"title":"...","description":"...","agentRole":"...","systemPrompt":"...","expectedArtifacts":[],"requiredActions":[]}}. Never repeat a successfully completed side-effect action or change a requested identifier. For a verification gap, propose a safe read-only verification task. Its systemPrompt must name each prerequisite task ID and identify the specific output, artifact, or receipt it consumes. Do not include a plan, tool action, metadata, explanation, or Markdown fence.`;
    let output: string;
    let responseRequestId: string | undefined;
    try {
      const result = await executePromptTask(agentId, {
        taskId: `${context.missionId}:${phase.id}:review-${reviewIndex}${retryScope}:attempt-${attempt}`,
        type: 'phase-review',
        prompt: `Review whether this phase's work satisfies its goal. Judge only actual task outputs and artifacts, not plans or proposed tool actions. Return exactly one JSON object using the required phase-review shape; do not include task metadata, a plan, tool actions, explanations, or Markdown fences.\n\n${reviewContext}${repair}`,
        phaseId: phase.id,
        context: {
          reviewAttempt: attempt,
          [BRAIN_ROUTING_SESSION_CONTEXT_KEY]: routingSessionId,
        },
        executionPolicy: PHASE_REVIEW_EXECUTION_POLICY,
      });
      output = result.output;
      responseRequestId = result.requestId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        { missionId: context.missionId, phaseId: phase.id, reviewIndex, attempt },
        'Phase review prompt task failed',
      );
      if (message.includes(BRAIN_MODEL_SELECTION_EXHAUSTED)) {
        throw new Error(`Unable to review phase ${phase.id}: Brain exhausted every eligible model. ${message}`, { cause: error });
      }
      if (message.includes(BRAIN_MODEL_SELECTION_RETRY)) {
        throw new Error(
          `Brain routing did not complete phase review for ${phase.id}; the Agent Runtime already exhausted its in-task routing retries. ${message}`,
          { cause: error },
        );
      }
      throw new Error(`Mission phase review failed for ${phase.id}: ${message}`, { cause: error });
    }

    previousResponse = output;
    let value: unknown;
    try {
      const normalized = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      value = JSON.parse(normalized);
    } catch (error) {
      validationIssue = `response must be valid JSON: ${error instanceof Error ? error.message : String(error)}`;
      await context.reportBrainComplaint(
        responseRequestId,
        `Mission phase-review validation failed: ${validationIssue}`,
      );
      continue;
    }

    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      validationIssue = 'response must be a JSON object';
      await context.reportBrainComplaint(
        responseRequestId,
        `Mission phase-review validation failed: ${validationIssue}`,
      );
      continue;
    }
    const review = value as Record<string, unknown>;
    if (
      typeof review.satisfied !== 'boolean'
      || !Array.isArray(review.gaps)
      || !review.gaps.every((gap) => typeof gap === 'string')
    ) {
      validationIssue = 'satisfied must be boolean and gaps must be a string array';
      await context.reportBrainComplaint(
        responseRequestId,
        `Mission phase-review validation failed: ${validationIssue}`,
      );
      continue;
    }
    review.gaps = review.gaps
      .map((gap) => sanitizeAgentMessage(gap, 'The phase evidence is incomplete.').text)
      .filter(Boolean);
    if (review.satisfied) {
      if (review.followUpTask !== null && review.followUpTask !== undefined) {
        validationIssue = 'followUpTask must be null when satisfied is true';
        await context.reportBrainComplaint(
          responseRequestId,
          `Mission phase-review validation failed: ${validationIssue}`,
        );
        continue;
      }
      // Phase Reviewer emits attributed monologue for satisfied review
      await context.emitMonologue({
        agentRole: 'phase-reviewer',
        phaseId: phase.id,
        thought: `Phase review ${reviewIndex} for "${phase.name}": I evaluated the completed task outputs and artifacts against the phase goal and found all requirements satisfied. The phase may be marked complete.`,
        text: `Phase review ${reviewIndex}: phase "${phase.name}" satisfied.`,
        data: { reviewIndex, satisfied: true, gaps: [], phaseId: phase.id, phaseName: phase.name },
      });
      return { satisfied: true, gaps: review.gaps as string[] };
    }

    const followUpTask = review.followUpTask;
    const proposal = followUpTask && typeof followUpTask === 'object' && !Array.isArray(followUpTask)
      ? followUpTask as Record<string, unknown>
      : {};
    const gapText = sanitizeAgentMessageList(
      (review.gaps as string[]).map((gap) => gap.trim()),
      `The phase "${phase.name}" has not yet been verified as complete.`,
    );
    const textOr = (key: string, fallback: string) =>
      typeof proposal[key] === 'string' && (proposal[key] as string).trim()
        ? (proposal[key] as string).trim()
        : fallback;
    const expectedArtifacts = Array.isArray(proposal.expectedArtifacts)
      ? proposal.expectedArtifacts.filter((artifact): artifact is string =>
        typeof artifact === 'string' && artifact.trim().length > 0 && artifact.length <= 200,
      ).map((artifact) => artifact.trim())
      : [];
    const candidateReview: MissionPhaseReview = {
      satisfied: false,
      gaps: review.gaps as string[],
      followUpTask: {
        title: textOr('title', 'Address the remaining phase requirement'),
        description: textOr('description', `Address the unmet phase outcome: ${gapText}`),
        agentRole: textOr('agentRole', 'mission-executor'),
        systemPrompt: textOr(
          'systemPrompt',
          `Resolve the following phase gap using available context and capabilities: ${gapText}. Do not repeat successfully completed side effects. Prerequisite task evidence: ${phase.tasks.map((task) => task.id).join(', ')}.`,
        ),
        expectedArtifacts,
        requiredActions: [],
      },
    };
    try {
      const applied = applyPhaseReview(plan, phase.id, candidateReview);
      if (!applied.amendment) {
        validationIssue = applied.gaps.slice(candidateReview.gaps.length).join('; ')
          || 'followUpTask must add a new, actionable task';
        await context.reportBrainComplaint(
          responseRequestId,
          `Mission phase-review validation failed: ${validationIssue}`,
        );
        continue;
      }
    } catch (error) {
      validationIssue = error instanceof Error ? error.message : String(error);
      await context.reportBrainComplaint(
        responseRequestId,
        `Mission phase-review validation failed: ${validationIssue}`,
      );
      continue;
    }
    // Phase Reviewer emits attributed monologue for review with gaps and follow-up task
    const followUpTitle = candidateReview.followUpTask?.title || 'unknown';
    await context.emitMonologue({
      agentRole: 'phase-reviewer',
      phaseId: phase.id,
      thought: `Phase review ${reviewIndex} for "${phase.name}": I identified ${candidateReview.gaps.length} unmet requirement(s): ${candidateReview.gaps.slice(0, 5).join('; ')}. I am proposing a follow-up task "${followUpTitle}" to address these gaps.`,
      text: `Phase review ${reviewIndex}: ${candidateReview.gaps.length} gap(s) found; proposing follow-up task.`,
      data: { reviewIndex, satisfied: false, gaps: candidateReview.gaps, followUpTaskTitle: followUpTitle, phaseId: phase.id, phaseName: phase.name },
    });
    return candidateReview;
  }
  const gap = `Phase review could not produce a valid assessment after ${MAX_PHASE_REVIEW_ATTEMPTS} attempts: ${validationIssue || 'invalid response'}`;
  logger.warn(
    { missionId: context.missionId, phaseId: phase.id, reviewIndex },
    'Phase review exhausted validation attempts',
  );
  // Phase Reviewer emits attributed monologue for failed review after max attempts
  await context.emitMonologue({
    agentRole: 'phase-reviewer',
    phaseId: phase.id,
    thought: `Phase review ${reviewIndex} for "${phase.name}": I could not produce a valid assessment after ${MAX_PHASE_REVIEW_ATTEMPTS} attempts. The phase remains unverified: ${gap}.`,
    text: `Phase review ${reviewIndex}: unable to produce valid assessment after ${MAX_PHASE_REVIEW_ATTEMPTS} attempts.`,
    data: { reviewIndex, satisfied: false, gaps: [gap], phaseId: phase.id, phaseName: phase.name, reason: 'max_attempts_exceeded' },
  });
  return {
    satisfied: false,
    gaps: [gap],
    followUpTask: {
      title: `Regroup and resolve phase gap: ${phase.name}`,
      description: gap,
      agentRole: 'mission-executor',
      systemPrompt: `Mission goal: ${missionGoal}\nPhase goal: ${phase.name} — ${phase.goal}\nReassess and resolve the phase outcome using the recorded outputs from prerequisite tasks ${phase.tasks.map((task) => task.id).join(', ')}. Do not repeat successfully completed side effects. Stay strictly within the stated mission and phase goals, and do not create or request design documents, plans, or substitute artifacts unless the mission goal explicitly requires them as deliverables. The phase remains unverified because: ${gap}`,
      expectedArtifacts: [],
      requiredActions: [],
    },
  };
}
