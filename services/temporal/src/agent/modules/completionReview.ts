import {
  BRAIN_MODEL_SELECTION_EXHAUSTED,
  BRAIN_MODEL_SELECTION_RETRY,
  BRAIN_ROUTING_SESSION_CONTEXT_KEY,
  isAgentConversationPayload,
  logger,
  sanitizeAgentMessage,
  sanitizeAgentMessageList,
} from '@stage7/shared';
import type { CompletedTaskSummary } from '../../types/workflow';
import type { AgentApi } from '../AgentApi';
import type { BrainClient } from '../../brain/BrainClient';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import {
  MAX_COMPLETION_REVIEW_ATTEMPTS,
  type PromptTaskRequest,
  type TaskExecutionResult,
} from './agentTypes';
import {
  MISSION_COMPLETION_REVIEW_EXECUTION_POLICY,
  MISSION_COMPLETION_REVIEWER_SYSTEM_PROMPT,
} from './systemPrompts';

export interface CompletionReviewContext {
  missionId: string;
  tenantId: string;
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

export async function reviewMissionCompletion(
  missionGoal: string,
  planSummary: string,
  completedTaskSummaries: CompletedTaskSummary[],
  context: CompletionReviewContext,
): Promise<{ satisfied: boolean; gaps: string[]; verificationFailed?: boolean }> {
  const missionRetryCount = context.missionRetryCount ?? 0;
  // Fresh routing session per review so repeated completion-review attempts
  // rotate to new models instead of exhausting the per-session exclusion list.
  const routingSessionId = `${context.missionId}:completion-review:${Date.now()}:${randomBytes(4).toString('hex')}`;
  const agentId = await context.getOrCreateAgent('mission-evaluator', MISSION_COMPLETION_REVIEWER_SYSTEM_PROMPT);

  const executePromptTask: (promptAgentId: string, request: PromptTaskRequest) => Promise<TaskExecutionResult> =
    context.executePromptTask ?? (async (_promptAgentId, request) => {
      if (!context.brainClient) {
        throw new Error('Completion review requires executePromptTask or brainClient in context');
      }
      const result = await context.brainClient.complete({
        prompt: request.prompt,
        systemPrompt: MISSION_COMPLETION_REVIEWER_SYSTEM_PROMPT,
        schema: z.unknown(),
        mode: 'review',
        requirements: {
          routingSessionId: typeof request.context?.[BRAIN_ROUTING_SESSION_CONTEXT_KEY] === 'string'
            ? request.context[BRAIN_ROUTING_SESSION_CONTEXT_KEY]
            : routingSessionId,
          missionId: context.missionId,
          attempt: typeof request.context?.reviewAttempt === 'number' ? request.context.reviewAttempt : 1,
          maxTokens: MISSION_COMPLETION_REVIEW_EXECUTION_POLICY.maxCompletionTokensPerCall,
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

  const isUnexecutedProposal = (output: string): boolean => {
    try {
      const value: unknown = JSON.parse(output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
      return !!value && typeof value === 'object' && 'action' in value && value.action === 'tool_use'
        && 'toolId' in value && typeof value.toolId === 'string'
        && 'parameters' in value && !!value.parameters && typeof value.parameters === 'object'
        && !Array.isArray(value.parameters);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return false;
    }
  };

  const removableFailures = completedTaskSummaries.filter((summary) =>
    /-mission-recovery-\d+(?:-\d+)*$/i.test(summary.taskId)
    && (summary.status === 'failed' || summary.status === 'incomplete'
      || (summary.status === 'completed' && isUnexecutedProposal(summary.output)))
    && !(summary.artifacts || []).length
    && !(summary.artifactNames || []).length
    && !(summary.requiredActions || []).length
    && !(summary.expectedArtifacts || []).length
    && !summary.requiresExternalAction
    && !/\b(?:unknown outcome|outcome unknown|outcome uncertain|uncertain)\b|outcome.?unknown/i.test(summary.output),
  );
  const omittedFailures = new Set(removableFailures.slice(0, -6));
  const reviewContext = JSON.stringify({
    missionGoal,
    planSummary,
    omittedHistoricalRecoveryFailures: omittedFailures.size,
    completedTaskSummaries: completedTaskSummaries.filter((summary) => !omittedFailures.has(summary)).map((summary) => ({
      ...summary,
      requiredActions: (summary.requiredActions || []).filter((action) => action.toolId !== '__external_action__'),
      requiresExternalAction: summary.requiresExternalAction
        || (summary.requiredActions || []).some((action) => action.toolId === '__external_action__'),
    })),
  });
  if (Buffer.byteLength(JSON.stringify(reviewContext), 'utf8') > 120_000) {
    return {
      satisfied: false,
      gaps: ['Mission completion review requires too much recorded evidence for a safe review; the mission needs human review.'],
      verificationFailed: true,
    };
  }
  let previousResponse = '';
  let validationIssue = '';

  for (let attempt = 1; attempt <= MAX_COMPLETION_REVIEW_ATTEMPTS; attempt++) {
    const repair = attempt === 1
      ? ''
      : `\n\nYour previous response was rejected: ${validationIssue}\nPrevious response: ${previousResponse.slice(0, 2_000)}\nIf incomplete, each gap must name a task ID, the unmet requirement, and the observed evidence explaining why it is unmet. Do not return generic gap text. Return exactly {"satisfied":true,"gaps":[]} or {"satisfied":false,"gaps":["task-specific explanation"]} as one JSON object.`;
    const retryScope = missionRetryCount > 0 ? `:retry-${missionRetryCount}` : '';
    let result: TaskExecutionResult;
    try {
      result = await executePromptTask(agentId, {
        taskId: `${context.missionId}:review:completion${retryScope}:attempt-${attempt}`,
        type: 'mission-completion-review',
        prompt: `Evaluate whether these observed mission results satisfy the mission goal. Check the actual results and the steps that ran; failed steps are not evidence of successful work, and claims that contradict what happened are unmet requirements. Return exactly one JSON object with the required completion-review shape.\n\n${reviewContext}${repair}`,
        phaseId: 'mission-review',
        context: {
          reviewAttempt: attempt,
          [BRAIN_ROUTING_SESSION_CONTEXT_KEY]: routingSessionId,
        },
        executionPolicy: MISSION_COMPLETION_REVIEW_EXECUTION_POLICY,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes(BRAIN_MODEL_SELECTION_EXHAUSTED)) {
        return { satisfied: false, gaps: [`Unable to review mission completion: Brain exhausted every eligible model. ${message}`] };
      }
      if (message.includes(BRAIN_MODEL_SELECTION_RETRY)) {
        return {
          satisfied: false,
          gaps: [`Brain routing did not complete mission review; the Agent Runtime already exhausted its in-task routing retries. ${message}`],
        };
      }
      return { satisfied: false, gaps: [`Mission completion review failed: ${message}`] };
    }

    previousResponse = result.output;
    let value: unknown;
    try {
      const normalized = result.output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      value = JSON.parse(normalized);
    } catch (error) {
      validationIssue = `response must be valid JSON: ${error instanceof Error ? error.message : String(error)}`;
      await context.reportBrainComplaint(
        result.requestId,
        `Mission completion-review validation failed: ${validationIssue}`,
      );
      continue;
    }

    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      validationIssue = 'response must be a JSON object';
      await context.reportBrainComplaint(
        result.requestId,
        `Mission completion-review validation failed: ${validationIssue}`,
      );
      continue;
    }
    const review = value as Record<string, unknown>;
    if (
      typeof review.satisfied !== 'boolean'
      || !Array.isArray(review.gaps)
      || !review.gaps.every((gap) => typeof gap === 'string' && gap.trim())
      || (review.satisfied && review.gaps.length > 0)
      || (!review.satisfied && review.gaps.length === 0)
    ) {
      validationIssue = 'satisfied must be boolean with no gaps when true, or at least one concrete string gap when false';
      await context.reportBrainComplaint(
        result.requestId,
        `Mission completion-review validation failed: ${validationIssue}`,
      );
      continue;
    }
    const reviewGaps = review.gaps
      .map((gap) => sanitizeAgentMessage(gap, '').text)
      .filter(Boolean);
    if (reviewGaps.length !== review.gaps.length) {
      validationIssue = 'every gap must be a user-facing explanation';
      await context.reportBrainComplaint(
        result.requestId,
        `Mission completion-review validation failed: ${validationIssue}`,
      );
      continue;
    }
    review.gaps = reviewGaps;
    if (
      !review.satisfied
      && (review.gaps as string[]).some((gap) => !completedTaskSummaries.some((summary) =>
        gap.toLocaleLowerCase().includes(summary.taskId.toLocaleLowerCase()),
      ))
    ) {
      validationIssue = 'each unmet requirement must identify the exact task ID and cite its evidence';
      await context.reportBrainComplaint(
        result.requestId,
        `Mission completion-review validation failed: ${validationIssue}`,
      );
      continue;
    }
    // Mission Evaluator emits attributed monologue for completion review
    await context.emitMonologue({
      agentRole: 'mission-evaluator',
      phaseId: 'mission-review',
      thought: review.satisfied
        ? `Mission completion review: I evaluated the observed task outputs and artifacts against the mission goal and found all requirements satisfied. The mission may complete.`
        : `Mission completion review: I evaluated the observed task outputs and artifacts against the mission goal and found ${reviewGaps.length} unmet requirement(s): ${sanitizeAgentMessageList(reviewGaps, 'the mission evidence is incomplete')}. The mission must not be marked complete.`,
      text: review.satisfied
        ? 'Mission completion review: all requirements satisfied.'
        : `Mission completion review: ${reviewGaps.length} unmet requirement(s) found.`,
      kind: 'completion-review',
      data: { satisfied: review.satisfied, gaps: reviewGaps },
    });
    return { satisfied: review.satisfied, gaps: reviewGaps };
  }
  const taskEvidence = completedTaskSummaries
    .map((summary) => `${summary.taskId} (${summary.expectedArtifacts?.join(', ') || summary.artifactNames.join(', ') || 'no named deliverable'})`)
    .join('; ');
  logger.warn(
    { missionId: context.missionId },
    "Mission completion review exhausted validation attempts",
  );
  const fallbackGap = `Mission completion could not be verified: the reviewer did not identify a task-specific unmet requirement after ${MAX_COMPLETION_REVIEW_ATTEMPTS} attempts. Check task evidence: ${taskEvidence || 'no completed task evidence was available'}.`;
  // Mission Evaluator emits attributed monologue for failed completion review after max attempts
  await context.emitMonologue({
    agentRole: 'mission-evaluator',
    phaseId: 'mission-review',
    thought: `Mission completion review: I could not produce a valid assessment after ${MAX_COMPLETION_REVIEW_ATTEMPTS} attempts. The mission remains unverified: ${fallbackGap}.`,
    text: `Mission completion review: unable to produce valid assessment after ${MAX_COMPLETION_REVIEW_ATTEMPTS} attempts.`,
    kind: 'completion-review',
    data: { satisfied: false, gaps: [fallbackGap], reason: 'max_attempts_exceeded' },
  });
  return {
    satisfied: false,
    gaps: [fallbackGap],
    verificationFailed: true,
  };
}

// isAgentConversationPayload is applied by sanitizeAgentMessage/sanitizeAgentMessageList
// during gap sanitization; imported for parity with the review validation pipeline.
void isAgentConversationPayload;
