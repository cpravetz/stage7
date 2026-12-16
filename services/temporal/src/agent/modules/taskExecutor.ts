import {
  BRAIN_OPTIMIZE_FOR_CONTEXT_KEY,
  BRAIN_ROUTING_SESSION_CONTEXT_KEY,
  isAgentConversationPayload,
  logger,
  sanitizeAgentMessage,
} from '@stage7/shared';
import type {
  AgentExecutionPolicy,
  AgentTask,
  MissionArtifact,
  Phase,
  Plan,
  Task,
} from '@stage7/shared';
import type { BrainClient } from '../../brain/BrainClient';
import { missionExecutionEvidenceGaps as missionExecutionEvidenceGapsImpl } from '../../types/workflow';
import type { CompletedTaskSummary, MissionPendingInteraction } from '../../types/workflow';
import type { AgentApi } from '../AgentApi';
import { MissionAgentRuntimeApiError } from '../AgentRuntimeConfig';
import { applyRuntimeTaskRequirements } from '../TaskRequirements';
import { buildTaskPrompt } from '../TaskPromptBuilder';
import { parseInterruption as parseTaskInterruption } from '../TaskInterruption';
import {
  invalidExpectedArtifacts,
  parseActionReceiptsLenient,
  parseAgentTaskResult,
  parseArtifactsLenient,
  warnExpectedArtifacts,
  withActionReceiptArtifactLenient,
} from '../TaskResultParser';
import type { ParsedTaskResultContext } from '../TaskResultParser';
import {
  remediateArtifactContent as remediateArtifactContentWithBrain,
  reviewArtifactAcceptance as reviewArtifactAcceptanceWithBrain,
} from './artifactHandling';
import {
  MAX_AGENT_TASK_WAIT_MS as DEFAULT_MAX_AGENT_TASK_WAIT_MS,
  MAX_SAFE_AGENT_TASK_RETRIES as DEFAULT_MAX_SAFE_AGENT_TASK_RETRIES,
  resolveTaskOptimizeFor,
} from './agentTypes';
import type { MissionAgentToolGrant, PromptTaskRequest, TaskExecutionResult } from './agentTypes';

export interface ExecuteTaskContext {
  missionId: string;
  tenantId?: string;
  broadcast?: (event: { type: string; missionId: string; timestamp: number; data?: any }) => Promise<void>;
  agentToolPolicies?: Map<string, MissionAgentToolGrant>;
  entityId?: string;
  assistantId?: string;
  createdBy?: string;
  missionRetryCount?: number;
  agentApi: AgentApi;
  brainClient?: BrainClient;
  taskAgentMap?: Map<string, string>;
  applyRuntimeTaskRequirements?: typeof applyRuntimeTaskRequirements;
  buildTaskPrompt?: typeof buildTaskPrompt;
  executePromptTask?: (agentId: string, request: PromptTaskRequest) => Promise<TaskExecutionResult>;
  parseInterruption?: (output: string) => TaskExecutionResult['interruption'] | undefined;
  missionExecutionEvidenceGaps?: typeof missionExecutionEvidenceGapsImpl;
  isAgentConversationPayload?: typeof isAgentConversationPayload;
  invalidExpectedArtifacts?: typeof invalidExpectedArtifacts;
  parseArtifactsLenient?: typeof parseArtifactsLenient;
  parseActionReceiptsLenient?: typeof parseActionReceiptsLenient;
  withActionReceiptArtifactLenient?: typeof withActionReceiptArtifactLenient;
  warnExpectedArtifacts?: typeof warnExpectedArtifacts;
  remediateArtifactContent?: (agentId: string, taskId: string, request: PromptTaskRequest, existing: MissionArtifact[], invalidNames: string[]) => Promise<MissionArtifact[] | null>;
  reviewArtifactAcceptance?: (agentId: string, taskId: string, request: PromptTaskRequest, artifacts: MissionArtifact[], expectedArtifacts: string[]) => Promise<{ accepted: string[]; rejected: string[]; reason?: string } | null>;
  waitForTaskCompletion?: (agentId: string, taskId: string, maxWaitMs?: number) => Promise<TaskExecutionResult>;
  parseTaskResult?: (task: AgentTask) => TaskExecutionResult;
  MissionAgentRuntimeApiError?: any;
  MAX_SAFE_AGENT_TASK_RETRIES?: number;
  MAX_AGENT_TASK_WAIT_MS?: number;
}

export interface ExecutePromptTaskContext {
  missionId: string;
  tenantId?: string;
  agentApi: AgentApi;
  taskAgentMap?: Map<string, string>;
  MAX_SAFE_AGENT_TASK_RETRIES?: number;
  MAX_AGENT_TASK_WAIT_MS?: number;
  waitForTaskCompletion?: (agentId: string, taskId: string, maxWaitMs?: number) => Promise<TaskExecutionResult>;
  parseTaskResult?: (task: AgentTask) => TaskExecutionResult;
  MissionAgentRuntimeApiError?: any;
  broadcast?: (event: { type: string; missionId: string; timestamp: number; data?: any }) => Promise<void>;
  brainClient?: BrainClient;
  parseInterruption?: (output: string) => TaskExecutionResult['interruption'] | undefined;
  invalidExpectedArtifacts?: typeof invalidExpectedArtifacts;
  parseArtifactsLenient?: typeof parseArtifactsLenient;
  parseActionReceiptsLenient?: typeof parseActionReceiptsLenient;
  withActionReceiptArtifactLenient?: typeof withActionReceiptArtifactLenient;
  warnExpectedArtifacts?: typeof warnExpectedArtifacts;
  remediateArtifactContent?: (agentId: string, taskId: string, request: PromptTaskRequest, existing: MissionArtifact[], invalidNames: string[]) => Promise<MissionArtifact[] | null>;
  reviewArtifactAcceptance?: (agentId: string, taskId: string, request: PromptTaskRequest, artifacts: MissionArtifact[], expectedArtifacts: string[]) => Promise<{ accepted: string[]; rejected: string[]; reason?: string } | null>;
}

export interface WaitForTaskCompletionContext {
  agentApi: AgentApi;
  parseTaskResult?: (task: AgentTask) => TaskExecutionResult;
  missionId?: string;
  broadcast?: ParsedTaskResultContext['broadcast'];
  agentIdForTask?: ParsedTaskResultContext['agentIdForTask'];
}

export type ParseTaskResultContext = ParsedTaskResultContext;

export async function executeTask(
  agentId: string,
  task: Task,
  phase: Phase,
  plan: Plan,
  requireCompletedReceipt: boolean,
  executionPolicy: AgentExecutionPolicy | undefined,
  completedTaskSummaries: CompletedTaskSummary[],
  retryGuidance: string | undefined,
  continuation: { response: string; pendingInteraction: MissionPendingInteraction } | undefined,
  missionGoal: string | undefined,
  userMessages: string[] | undefined,
  context: ExecuteTaskContext,
): Promise<TaskExecutionResult> {
  const applyRequirements = context.applyRuntimeTaskRequirements ?? applyRuntimeTaskRequirements;
  const buildPrompt = context.buildTaskPrompt ?? buildTaskPrompt;
  const evidenceGapsFor = context.missionExecutionEvidenceGaps ?? missionExecutionEvidenceGapsImpl;
  const isConversationPayload = context.isAgentConversationPayload ?? isAgentConversationPayload;
  const executePrompt = context.executePromptTask ?? ((promptAgentId: string, request: PromptTaskRequest) => executePromptTask(promptAgentId, request, {
    missionId: context.missionId,
    tenantId: context.tenantId,
    agentApi: context.agentApi,
    taskAgentMap: context.taskAgentMap,
    MAX_SAFE_AGENT_TASK_RETRIES: context.MAX_SAFE_AGENT_TASK_RETRIES,
    MAX_AGENT_TASK_WAIT_MS: context.MAX_AGENT_TASK_WAIT_MS,
    waitForTaskCompletion: context.waitForTaskCompletion,
    parseTaskResult: context.parseTaskResult,
    MissionAgentRuntimeApiError: context.MissionAgentRuntimeApiError,
    broadcast: context.broadcast,
    brainClient: context.brainClient,
    parseInterruption: context.parseInterruption,
    invalidExpectedArtifacts: context.invalidExpectedArtifacts,
    parseArtifactsLenient: context.parseArtifactsLenient,
    parseActionReceiptsLenient: context.parseActionReceiptsLenient,
    withActionReceiptArtifactLenient: context.withActionReceiptArtifactLenient,
    warnExpectedArtifacts: context.warnExpectedArtifacts,
    remediateArtifactContent: context.remediateArtifactContent,
    reviewArtifactAcceptance: context.reviewArtifactAcceptance,
  }));
  applyRequirements(task, missionGoal);
  const dependencyIds = task.dependsOnTaskIds || [];
  const completedById = new Map(completedTaskSummaries.map((summary) => [summary.taskId, summary]));
  const completedDependencies: CompletedTaskSummary[] = [];
  const missingDependencies: string[] = [];
  for (const dependencyId of dependencyIds) {
    const summary = completedById.get(dependencyId);
    if (summary) completedDependencies.push(summary);
    else missingDependencies.push(dependencyId);
  }
  if (missingDependencies.length > 0) {
    logger.warn(
      { missionId: context.missionId, taskId: task.id, missingDependencies },
      'Executing task with unavailable completed dependency results; agent must recover or report internal blocker',
    );
  }
  const basePrompt = buildPrompt(task, phase, plan, completedDependencies, missionGoal);
  const continuationPrompt = continuation
    ? [
      `This task is resuming after a ${continuation.pendingInteraction.kind === 'user_input' ? 'user question' : 'tool permission'} interruption.`,
      ...(continuation.pendingInteraction.question
        ? [`The question you previously asked was: ${continuation.pendingInteraction.question}`]
        : []),
      `The user's response to that interruption is: ${continuation.response}`,
      continuation.pendingInteraction.actionReceipts?.length
        ? `Steps completed before the interruption (do not repeat actions that already succeeded or may have had side effects): ${JSON.stringify(continuation.pendingInteraction.actionReceipts)}`
        : '',
      'Interpret the response against the question above. Do not repeat or rephrase the same question. Use the response, mission context, and reasonable assumptions to continue; ask a follow-up only for a specific essential fact that remains unresolved.',
    ].filter(Boolean).join('\n')
    : '';
  const taskPrompt = [
    basePrompt,
    ...(userMessages?.length
      ? [`Subsequent user messages (in order; use these as mission context and do not ask again for values already supplied): ${JSON.stringify(userMessages)}`]
      : []),
    ...(missingDependencies.length > 0
      ? [`Missing completed dependency results for task ID(s): ${missingDependencies.join(', ')}. Do not treat this as mission failure and do not ask the user for another task's output. Recreate the missing input yourself from the context and available evidence, or redo the source task's work with a different approach. Report a specific internal blocker only if it cannot be recovered.`]
      : []),
    ...(retryGuidance ? [`Retry guidance for remaining work:\n${retryGuidance}`] : []),
    ...(continuationPrompt ? [continuationPrompt] : []),
  ].join('\n\n');
  const result = await executePrompt(agentId, {
    taskId: continuation
      ? `${context.missionId}:${phase.id}:${task.id}:resume-${continuation.pendingInteraction.resumeCount + 1}`
      : `${context.missionId}:${phase.id}:${task.id}${userMessages?.length ? `:user-${Date.now()}` : ''}`,
    type: task.agentRole,
    prompt: taskPrompt,
    phaseId: phase.id,
    expectedArtifacts: task.expectedArtifacts || [],
    requiredActions: task.requiredActions || [],
    requiresExternalAction: task.requiresExternalAction === true,
    context: {
      ...(missionGoal ? { missionGoal, taskObjective: `${task.title}\n${task.description}` } : {}),
      missionOwned: true,
      [BRAIN_ROUTING_SESSION_CONTEXT_KEY]: `${context.missionId}:task:${phase.id}:${task.id}`,
      [BRAIN_OPTIMIZE_FOR_CONTEXT_KEY]: resolveTaskOptimizeFor(task),
      ...(continuation?.pendingInteraction.question
        ? {
            priorUserQuestion: continuation.pendingInteraction.question,
            priorUserResponse: continuation.response,
          }
        : {}),
      ...(continuation?.pendingInteraction.actionReceipts
        ? { priorActionReceipts: continuation.pendingInteraction.actionReceipts }
        : {}),
    },
    requireCompletedReceipt,
    executionPolicy,
    retryGuidance,
  });
  if (result.interruption) return result;
  const evidenceGaps = evidenceGapsFor(
    { ...plan, phases: [{ ...phase, tasks: [task] }] },
    [{ phaseId: phase.id, status: 'completed', tasks: [{ taskId: task.id, status: 'completed', artifacts: result.artifacts, output: result.output }] }],
  );
  // A structured payload (tool manifest, plan, receipt dump) is internal
  // transport, not a task result. Treat it as an incomplete result so the
  // orchestrator retries the task with different guidance instead of
  // recording internal data as the deliverable or showing it to the user.
  const structuredOutput = typeof result.output === 'string'
    && isConversationPayload(result.output);
  const structuredGap = structuredOutput
    ? `Task "${task.title}" (${task.id}) returned internal structured data instead of a user-facing result.`
    : '';
  const incompleteReason = [result.incompleteReason, ...evidenceGaps, structuredGap].filter(Boolean).join(' ');
  return incompleteReason
    ? { ...result, incompleteReason }
    : result;
}

export async function executePromptTask(
  agentId: string,
  request: PromptTaskRequest,
  context: ExecutePromptTaskContext,
): Promise<TaskExecutionResult> {
  const missionId = context.missionId;
  const agentApi = context.agentApi;
  const taskAgentMap = context.taskAgentMap ?? new Map<string, string>();
  const maxSafeRetries = context.MAX_SAFE_AGENT_TASK_RETRIES ?? DEFAULT_MAX_SAFE_AGENT_TASK_RETRIES;
  const ApiError = (context.MissionAgentRuntimeApiError ?? MissionAgentRuntimeApiError) as typeof MissionAgentRuntimeApiError;
  const parseInterruptionFor = context.parseInterruption ?? parseTaskInterruption;
  const parseArtifacts = context.parseArtifactsLenient ?? parseArtifactsLenient;
  const parseReceipts = context.parseActionReceiptsLenient ?? parseActionReceiptsLenient;
  const withReceiptArtifact = context.withActionReceiptArtifactLenient ?? withActionReceiptArtifactLenient;
  const warnArtifacts = context.warnExpectedArtifacts ?? warnExpectedArtifacts;
  const invalidArtifacts = context.invalidExpectedArtifacts ?? invalidExpectedArtifacts;
  const waitForCompletion = context.waitForTaskCompletion ?? ((waitingAgentId: string, waitingTaskId: string, maxWaitMs?: number) => waitForTaskCompletion(waitingAgentId, waitingTaskId, maxWaitMs ?? context.MAX_AGENT_TASK_WAIT_MS ?? DEFAULT_MAX_AGENT_TASK_WAIT_MS, {
    agentApi,
    parseTaskResult: context.parseTaskResult,
    missionId,
    broadcast: context.broadcast,
    agentIdForTask: (taskId: string) => taskAgentMap.get(taskId),
  }));
  const remediateArtifacts = async (remediateAgentId: string, remediateTaskId: string, remediateRequest: PromptTaskRequest, existing: MissionArtifact[], invalidNames: string[]): Promise<MissionArtifact[] | null> => {
    if (context.remediateArtifactContent) {
      return context.remediateArtifactContent(remediateAgentId, remediateTaskId, remediateRequest, existing, invalidNames);
    }
    if (context.brainClient) {
      return remediateArtifactContentWithBrain(remediateAgentId, remediateTaskId, remediateRequest, existing, invalidNames, { missionId, brainClient: context.brainClient ?? null, logger });
    }
    return null;
  };
  const reviewArtifacts = async (reviewAgentId: string, reviewTaskId: string, reviewRequest: PromptTaskRequest, artifacts: MissionArtifact[], expectedArtifacts: string[]): Promise<{ accepted: string[]; rejected: string[]; reason?: string } | null> => {
    if (context.reviewArtifactAcceptance) {
      return context.reviewArtifactAcceptance(reviewAgentId, reviewTaskId, reviewRequest, artifacts, expectedArtifacts);
    }
    if (context.brainClient) {
      return reviewArtifactAcceptanceWithBrain(reviewAgentId, reviewTaskId, reviewRequest, artifacts, expectedArtifacts, { missionId, brainClient: context.brainClient ?? null, logger });
    }
    return null;
  };
  const taskData = {
    taskId: request.taskId,
    type: request.type,
    input: {
      prompt: request.prompt,
      context: {
        ...request.context,
        missionId,
        ...(request.phaseId ? { phaseId: request.phaseId } : {}),
        taskId: request.taskId,
        expectedArtifacts: request.expectedArtifacts || [],
        requiredActions: request.requiredActions || [],
        requiresExternalAction: request.requiresExternalAction === true,
        ...(request.executionPolicy ? { executionPolicy: request.executionPolicy } : {}),
      },
    },
    priority: 1,
    status: 'pending',
  };

  const submitted = await agentApi.api<AgentTask>(
    agentApi.missionAgentPath(agentId, 'tasks'),
    { method: 'POST', body: JSON.stringify(taskData) }
  );
  taskAgentMap.set(submitted.taskId, agentId);

  const executePath = agentApi.missionAgentPath(agentId, 'tasks', submitted.taskId, 'execute');
  let completed: AgentTask | undefined;
  let recoveredResult: TaskExecutionResult | undefined;
  for (let retry = 0; retry <= maxSafeRetries; retry++) {
    try {
      completed = await agentApi.api<AgentTask>(executePath, {
        method: 'POST',
        body: JSON.stringify({
          requireCompletedReceipt: request.requireCompletedReceipt || false,
          ...(request.retryGuidance ? { retryGuidance: request.retryGuidance } : {}),
        }),
      });
      break;
    } catch (error) {
      if (
        error instanceof ApiError
        && error.path === executePath
        && error.status === 500
        && error.message.includes('is already running')
      ) {
        logger.warn(
          { missionId, agentId, taskId: submitted.taskId },
          'Agent task is already running; waiting for its persisted result instead of executing it again',
        );
        recoveredResult = await waitForCompletion(agentId, submitted.taskId);
        break;
      }
      if (
        retry >= maxSafeRetries
        || !(error instanceof ApiError)
        || error.path !== executePath
        || error.status < 500
        || (error.failureCode !== undefined && error.failureCode !== 'TRANSIENT_SERVICE_ERROR')
      ) {
        throw error;
      }
      logger.warn(
        { missionId, agentId, taskId: submitted.taskId, status: error.status },
        'Retrying failed Agent task once from saved progress',

      );
    }
  }
  if (recoveredResult) {
    const interruption = parseInterruptionFor(recoveredResult.output);
    return interruption ? { ...recoveredResult, interruption } : recoveredResult;
  }
  if (!completed) throw new Error(`Agent task ${submitted.taskId} returned no execution response`);
  if (completed.status !== 'completed') {
    throw new Error(completed.error || `Agent task ${submitted.taskId} returned status '${completed.status}'`);
  }
  const result = completed.result as Partial<TaskExecutionResult> | undefined;
  const output = typeof result?.output === 'string' ? result.output : '';
  const model = result?.model;
  const provider = result?.provider;
  const requestId = result?.requestId;
  const reasoning = typeof result?.reasoning === 'string' && result.reasoning.trim().length > 0
    ? result.reasoning
    : undefined;

  const interruption = parseInterruptionFor(output);
  if (interruption) {
    const actionReceipts = parseReceipts(result?.actionReceipts, submitted.taskId);
    return {
      output,
      artifacts: withReceiptArtifact([], actionReceipts, submitted.taskId),
      actionReceipts,
      interruption,
      tokensUsed: 0,
      model,
      provider,
      requestId,
      reasoning,
    }
  }

  const expectedArtifacts = request.expectedArtifacts || [];
  const artifacts = parseArtifacts(result?.artifacts, output, expectedArtifacts, submitted.taskId);
  warnArtifacts(artifacts, expectedArtifacts, submitted.taskId);
  // Validate that produced artifacts carry substantive content, not just
  // headings/comments/placeholders. If validation fails, ask the Brain to
  // remediate and re-validate; the task only completes when every expected
  // artifact is substantively present.
  for (let attempt = 0; attempt <= 1; attempt++) {
    const invalid = invalidArtifacts(artifacts, expectedArtifacts);
    if (invalid.length === 0) break;
    const remediated = await remediateArtifacts(
      agentId,
      submitted.taskId,
      request,
      artifacts,
      invalid,
    );
    if (!remediated) break;
    for (const artifact of remediated) {
      const index = artifacts.findIndex((existing) => existing.name === artifact.name);
      if (index >= 0) artifacts.splice(index, 1, artifact);
      else artifacts.push(artifact);
    }
  }
  // Final validation: if any expected artifact is still invalid, fail the
  // task rather than declaring it complete without satisfactory deliverables.
  const stillInvalid = invalidArtifacts(artifacts, expectedArtifacts);
  if (stillInvalid.length > 0) {
    throw new Error(
      `Task "${submitted.taskId}" cannot be declared complete without satisfactory deliverables: artifact(s) have no substantive content after remediation: ${stillInvalid.join(', ')}.`,
    );
  }
  // Acceptance review: verify each produced artifact against the task's
  // declared intent before the task is marked complete. An artifact is only
  // 'accepted' when the reviewer confirms it fulfills the task purpose; an
  // artifact that merely exists (or was remediated for substance) is not
  // sufficient. Tasks that depend on this task's artifacts must wait until
  // those artifacts have been accepted.
  const acceptance = await reviewArtifacts(
    agentId,
    submitted.taskId,
    request,
    artifacts,
    expectedArtifacts,
  );
  if (acceptance && acceptance.rejected.length > 0) {
    throw new Error(
      `Task "${submitted.taskId}" artifacts were not accepted: ${acceptance.rejected.join(', ')}. Reason: ${acceptance.reason || 'not specified'}.`,
    );
  }
  const actionReceipts = parseReceipts(result?.actionReceipts, submitted.taskId);
  const tokensUsed = typeof result?.tokensUsed === 'number' ? result.tokensUsed : 0;
  if (reasoning && context.broadcast) {
    await context.broadcast({
      type: 'monologue',
      missionId,
      timestamp: Date.now(),
      data: {
        agentId,
        taskId: submitted.taskId,
        phaseId: request.phaseId,
        thought: reasoning,
        text: sanitizeAgentMessage(reasoning, 'An Agent reported progress on this task.').text,
      },
    });
  }
  return {
    output,
    ...(result?.incompleteReason ? { incompleteReason: result.incompleteReason } : {}),
    artifacts: withReceiptArtifact(artifacts, actionReceipts, submitted.taskId),
    actionReceipts,
    tokensUsed,
    model,
    provider,
    requestId,
    reasoning,
    ...(result?.runMetrics ? { runMetrics: result.runMetrics } : {}),
  };
}

export function parseInterruption(
  output: string,
): TaskExecutionResult['interruption'] | undefined {
  return parseTaskInterruption(output);
}

export async function waitForTaskCompletion(
  agentId: string,
  taskId: string,
  maxWaitMs: number,
  context: WaitForTaskCompletionContext,
): Promise<TaskExecutionResult> {
  const taskUpdate = await context.agentApi.awaitTaskUpdate(agentId, taskId, maxWaitMs);
  const parseResult = context.parseTaskResult ?? ((task: AgentTask) => {
    if (!context.missionId) {
      throw new Error('waitForTaskCompletion requires parseTaskResult or missionId in context');
    }
    return parseTaskResult(task, {
      missionId: context.missionId,
      broadcast: context.broadcast,
      agentIdForTask: context.agentIdForTask,
    });
  });
  return parseResult(taskUpdate);
}

export function parseTaskResult(task: AgentTask, context: ParseTaskResultContext): TaskExecutionResult {
  return parseAgentTaskResult(task, context);
}
