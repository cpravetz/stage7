import {
  BRAIN_ROUTING_SESSION_CONTEXT_KEY,
  Plan,
  logger,
} from '@stage7/shared';
import { z } from 'zod';
import type { AgentApi } from '../AgentApi';
import type { BrainClient } from '../../brain/BrainClient';
import {
  PLANNER_EXECUTION_POLICY,
  PLANNER_SYSTEM_PROMPT,
  generateValidPlan,
  type PlannerCompletionRequest,
  type PlannerProgressReporter,
} from '../../planner/MissionPlanner';
import type {
  MissionAgentToolGrant,
  PromptTaskRequest,
  TaskExecutionResult,
} from './agentTypes';

export interface GeneratePlanContext {
  missionId: string;
  tenantId: string;
  broadcast?: (event: { type: string; missionId: string; timestamp: number; data?: unknown }) => Promise<void>;
  agentToolPolicies?: Map<string, MissionAgentToolGrant>;
  entityId?: string;
  assistantId?: string;
  createdBy?: string;
  missionRetryCount?: number;
  agentApi?: AgentApi;
  brainClient?: BrainClient;
  agentCache?: Map<string, string>;
  taskAgentMap?: Map<string, string>;
  getOrCreateAgent: (agentRole: string, systemPrompt: string) => Promise<string>;
  registerPlannerAgent: (systemPrompt: string) => Promise<string>;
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
  executePromptTask?: (agentId: string, request: PromptTaskRequest) => Promise<TaskExecutionResult>;
}

export async function generatePlan(
  prompt: string,
  context?: Record<string, unknown>,
  onProgress?: PlannerProgressReporter,
  runtimeContext?: GeneratePlanContext,
): Promise<Plan> {
  let planContext = context;
  let progressReporter = onProgress;
  let deps = runtimeContext;
  const isRuntimeContext = (value: unknown): value is GeneratePlanContext =>
    !!value && typeof value === 'object'
    && (typeof (value as GeneratePlanContext).getOrCreateAgent === 'function'
      || typeof (value as GeneratePlanContext).emitMonologue === 'function');
  if (!deps && isRuntimeContext(progressReporter)) {
    deps = progressReporter;
    progressReporter = undefined;
  }
  if (!deps && isRuntimeContext(planContext)) {
    deps = planContext;
    planContext = undefined;
  }
  if (!deps) {
    throw new Error('generatePlan requires a runtime context with getOrCreateAgent, emitMonologue, and reportBrainComplaint');
  }
  const runtime: GeneratePlanContext = deps;
  const missionRetryCount = runtime.missionRetryCount ?? 0;
  const agentId = await runtime.registerPlannerAgent(PLANNER_SYSTEM_PROMPT);
  const executePromptTask: (promptAgentId: string, request: PromptTaskRequest) => Promise<TaskExecutionResult> =
    runtime.executePromptTask ?? (async (_promptAgentId, request) => {
      if (!runtime.brainClient) {
        throw new Error('generatePlan requires executePromptTask or brainClient in context');
      }
      const result = await runtime.brainClient.complete({
        prompt: request.prompt,
        systemPrompt: PLANNER_SYSTEM_PROMPT,
        schema: z.unknown(),
        mode: 'plan',
        requirements: {
          routingSessionId: typeof request.context?.[BRAIN_ROUTING_SESSION_CONTEXT_KEY] === 'string'
            ? request.context[BRAIN_ROUTING_SESSION_CONTEXT_KEY] as string
            : `${runtime.missionId}:planner`,
          missionId: runtime.missionId,
          attempt: typeof request.context?.plannerAttempt === 'number' ? request.context.plannerAttempt : 1,
          maxTokens: PLANNER_EXECUTION_POLICY.maxCompletionTokensPerCall,
          ...(runtime.createdBy ? { userId: runtime.createdBy } : {}),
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
  let responseRequestId: string | undefined;
  await runtime.emitMonologue({
    agentRole: 'planner',
    phaseId: 'planning',
    thought: `Planning mission: ${prompt.slice(0, 200)}. I will generate a new plan for this goal.`,
    text: `Planning mission: ${prompt.slice(0, 200)}. I will generate a new plan for this goal.`,
  });
  return generateValidPlan(prompt, planContext, runtime.missionId, async (request: PlannerCompletionRequest) => {
    const result = await executePromptTask(agentId, {
      taskId: `${runtime.missionId}:planner${missionRetryCount > 0 ? `:retry-${missionRetryCount}` : ''}:attempt-${request.attempt}`,
      type: 'planning',
      prompt: request.prompt,
      phaseId: 'planning',
      context: {
        plannerAttempt: request.attempt,
        ...(request.routingSessionId
          ? { [BRAIN_ROUTING_SESSION_CONTEXT_KEY]: request.routingSessionId }
          : {}),
      },
      executionPolicy: PLANNER_EXECUTION_POLICY,
    });
    responseRequestId = result.requestId;
    if (result.reasoning) {
      await runtime.emitMonologue({
        agentRole: 'planner',
        phaseId: 'planning',
        taskId: request.attempt ? `${runtime.missionId}:planner:attempt-${request.attempt}` : undefined,
        thought: result.reasoning,
        text: result.reasoning,
      });
    }
    return result.output;
  }, async (reason) => {
    logger.warn({ missionId: runtime.missionId, reason }, 'Mission planner validation failed');
    await runtime.reportBrainComplaint(
      responseRequestId,
      `Mission planner validation failed: ${reason}`,
    );
    await runtime.emitMonologue({
      agentRole: 'planner',
      phaseId: 'planning',
      thought: `Planner validation rejected an attempt: ${reason}. I will request a corrected plan.`,
      text: `Planner validation rejected an attempt: ${reason}. I will request a corrected plan.`,
    });
  }, async (progress) => {
    await progressReporter?.(progress);
    await runtime.emitMonologue({
      agentRole: 'planner',
      phaseId: 'planning',
      thought: `Planner attempt ${progress.attempt} ${progress.status}: ${progress.reason}`,
      text: `Planner attempt ${progress.attempt} ${progress.status}: ${progress.reason}`,
      data: { attempt: progress.attempt, status: progress.status, reason: progress.reason, transient: progress.transient },
    });
  });
}
