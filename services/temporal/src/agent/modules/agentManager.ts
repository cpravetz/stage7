import {
  BRAIN_MODEL_SELECTION_EXHAUSTED,
  BRAIN_MODEL_SELECTION_RETRY,
  BRAIN_ROUTING_SESSION_CONTEXT_KEY,
  AgentDefinition,
  AgentToolPolicy,
  Plan,
  logger,
  sanitizeAgentMessage,
} from '@stage7/shared';
import { z } from 'zod';
import { MissionAgentRuntimeApiError, missionAgentRoleKey, missionAgentRoleLabel } from '../AgentRuntimeConfig';
import type { AgentApi } from '../AgentApi';
import type { BrainClient } from '../../brain/BrainClient';
import { extractMissionAgents } from './agentIdentity';
import {
  resolveAgentIdentity,
  type MissionAgentToolGrant,
  type PromptTaskRequest,
  type TaskExecutionResult,
} from './agentTypes';
import { assertToolAccess, resolveToolAccess } from './toolPolicyManager';
import { PLANNER_EXECUTION_POLICY, PLANNER_SYSTEM_PROMPT } from './systemPrompts';

export interface RegisterPlannerAgentContext {
  missionId: string;
  tenantId: string;
  broadcast?: (event: { type: string; missionId: string; timestamp: number; data?: unknown }) => Promise<void>;
  agentToolPolicies: Map<string, MissionAgentToolGrant>;
  entityId?: string;
  assistantId?: string;
  createdBy?: string;
  missionRetryCount?: number;
  agentApi: AgentApi;
  agentCache: Map<string, string>;
  resolveToolAccess?: (agentRole: string, agentToolPolicies: Map<string, MissionAgentToolGrant>) => { tools: string[]; policy?: AgentToolPolicy };
  assertToolAccess?: (agent: AgentDefinition, role: string, agentToolPolicies: Map<string, MissionAgentToolGrant>) => void;
}

export interface EvaluatePlanLoadContext {
  missionId: string;
  tenantId: string;
  broadcast?: (event: { type: string; missionId: string; timestamp: number; data?: unknown }) => Promise<void>;
  agentToolPolicies: Map<string, MissionAgentToolGrant>;
  entityId?: string;
  assistantId?: string;
  createdBy?: string;
  missionRetryCount?: number;
  agentApi: AgentApi;
  brainClient?: BrainClient;
  agentCache: Map<string, string>;
  taskAgentMap?: Map<string, string>;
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
  executePromptTask?: (agentId: string, request: PromptTaskRequest) => Promise<TaskExecutionResult>;
  resolveToolAccess?: (agentRole: string, agentToolPolicies: Map<string, MissionAgentToolGrant>) => { tools: string[]; policy?: AgentToolPolicy };
  assertToolAccess?: (agent: AgentDefinition, role: string, agentToolPolicies: Map<string, MissionAgentToolGrant>) => void;
}

export interface GetOrCreateAgentContext {
  missionId: string;
  tenantId: string;
  broadcast?: (event: { type: string; missionId: string; timestamp: number; data?: unknown }) => Promise<void>;
  agentToolPolicies: Map<string, MissionAgentToolGrant>;
  entityId?: string;
  assistantId?: string;
  createdBy?: string;
  missionRetryCount?: number;
  agentApi: AgentApi;
  agentCache: Map<string, string>;
  taskAgentMap?: Map<string, string>;
  resolveToolAccess?: (agentRole: string, agentToolPolicies: Map<string, MissionAgentToolGrant>) => { tools: string[]; policy?: AgentToolPolicy };
  assertToolAccess?: (agent: AgentDefinition, role: string, agentToolPolicies: Map<string, MissionAgentToolGrant>) => void;
}

interface ToolAccessContext {
  agentToolPolicies: Map<string, MissionAgentToolGrant>;
  resolveToolAccess?: (agentRole: string, agentToolPolicies: Map<string, MissionAgentToolGrant>) => { tools: string[]; policy?: AgentToolPolicy };
  assertToolAccess?: (agent: AgentDefinition, role: string, agentToolPolicies: Map<string, MissionAgentToolGrant>) => void;
}

function resolveToolAccessFor(context: ToolAccessContext, agentRole: string): { tools: string[]; policy?: AgentToolPolicy } {
  return context.resolveToolAccess
    ? context.resolveToolAccess(agentRole, context.agentToolPolicies)
    : resolveToolAccess(agentRole, context.agentToolPolicies);
}

function assertToolAccessFor(context: ToolAccessContext, agent: AgentDefinition, role: string): void {
  if (context.assertToolAccess) {
    context.assertToolAccess(agent, role, context.agentToolPolicies);
  } else {
    assertToolAccess(agent, role, context.agentToolPolicies);
  }
}

/**
 * @deprecated Brain is stateless cognition on demand; prefer BrainClient directly.
 * Planner is a mode of thinking, not a separate agent.
 */
export async function registerPlannerAgent(systemPrompt: string, context: RegisterPlannerAgentContext): Promise<string> {
  const missionRetryCount = context.missionRetryCount ?? 0;
  const retryScope = missionRetryCount > 0 ? `-retry-${missionRetryCount}` : '';
  const agentId = `agent-${context.missionId}-planner${retryScope}`;
  if (context.agentCache.has('planner')) return context.agentCache.get('planner')!;

  try {
    const existing = await context.agentApi.api<AgentDefinition>(context.agentApi.missionAgentPath(agentId));
    if (existing.id) {
      assertToolAccessFor(context, existing, 'planner');
      await context.agentApi.api(context.agentApi.missionAgentPath(agentId, 'start'), { method: 'POST' });
      context.agentCache.set('planner', agentId);
      return agentId;
    }
  } catch (error) {
    if (!(error instanceof MissionAgentRuntimeApiError) || error.status !== 404) {
      throw error;
    }
  }

  const toolAccess = resolveToolAccessFor(context, 'planner');
  const identity = resolveAgentIdentity('planner');
  const definition: AgentDefinition = {
    id: agentId,
    tenantId: context.tenantId,
    name: identity.agentName,
    description: `Planner agent for mission ${context.missionId}`,
    type: identity.agentRole,
    systemPrompt,
    tools: toolAccess.tools,
    ...(toolAccess.policy ? { toolPolicy: toolAccess.policy } : {}),
    metadata: { missionId: context.missionId, agentRole: identity.agentRole, ...(context.createdBy ? { createdBy: context.createdBy } : {}) },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await context.agentApi.api(context.agentApi.missionAgentsPath(), { method: 'POST', body: JSON.stringify(definition) });
  await context.agentApi.api(context.agentApi.missionAgentPath(agentId, 'start'), { method: 'POST' });
  context.agentCache.set('planner', agentId);
  return agentId;
}

/**
 * The Mission Planner evaluates whether an existing persisted plan can be
 * loaded/reused for this mission, retry, or resume. This is an explicit agent
 * thought: "Can I load an existing plan or do I need to create a new one?"
 * The decision and its reasoning are broadcast as an attributed monologue so
 * the UI can render the planner's rationale instead of a silent reuse.
 */
export async function evaluatePlanLoad(
  params: {
    missionId: string;
    prompt: string;
    context?: Record<string, unknown>;
    existingPlan?: Plan | null;
    isRetry?: boolean;
    isResume?: boolean;
    checkpointPlan?: Plan | null;
  },
  context: EvaluatePlanLoadContext,
): Promise<{ loadExisting: boolean; plan?: Plan; reason: string; taskId?: string; response?: string; disposition: 'load_existing' | 'regenerate_plan' | 'retry_task' | 'direct_response' }> {
  const candidate = params.existingPlan || params.checkpointPlan;
  const agentId = await registerPlannerAgent(PLANNER_SYSTEM_PROMPT, context);
  const taskPrompt = [
    `Mission goal and current context:\n${params.prompt}`,
    candidate ? `Existing plan:\n${JSON.stringify(candidate).slice(0, 24_000)}` : 'Existing plan: none',
    'Use mission reasoning to decide how to handle this planning cycle.',
    'Choose one disposition:',
    '- load_existing: the existing plan is still correct and the new input requires no plan change.',
    '- retry_task: the feedback requires retrying or correcting one task only; do not change the plan.',
    '- regenerate_plan: user feedback changes the goal, scope, dependencies, or multiple tasks.',
    '- direct_response: the input is only a question or conversational response and no mission work is needed.',
    'Treat a request to produce code, a website, a server, a document, a file, an integration, or another concrete deliverable as a change to required work, not as conversation.',
    'Treat a terminal or resumed mission as open work when the subsequent user message adds a deliverable or implementation requirement; generate a plan that explicitly accomplishes that requirement.',
    'Do not load the existing plan merely because it is nearby. It may remain valid only when the later input does not change, expand, or contradict its required outcome.',
    'For direct_response, provide response with the exact factual answer or acknowledgement.',
    'Return exactly JSON: {"disposition":"load_existing|retry_task|regenerate_plan|direct_response","reason":"brief evidence-based reason","taskId":"task id when retry_task, otherwise omit","response":"direct response text when disposition is direct_response"}.',
  ].join('\n\n');
  const routingSessionId = `${params.missionId}:planner:feedback-disposition:${Date.now()}`;
  const executePromptTask: (promptAgentId: string, request: PromptTaskRequest) => Promise<TaskExecutionResult> =
    context.executePromptTask ?? (async (_promptAgentId, request) => {
      if (!context.brainClient) {
        throw new Error('evaluatePlanLoad requires executePromptTask or brainClient in context');
      }
      const result = await context.brainClient.complete({
        prompt: request.prompt,
        systemPrompt: PLANNER_SYSTEM_PROMPT,
        schema: z.unknown(),
        mode: 'plan',
        requirements: {
          routingSessionId: typeof request.context?.[BRAIN_ROUTING_SESSION_CONTEXT_KEY] === 'string'
            ? request.context[BRAIN_ROUTING_SESSION_CONTEXT_KEY]
            : routingSessionId,
          missionId: params.missionId,
          attempt: 1,
          maxTokens: PLANNER_EXECUTION_POLICY.maxCompletionTokensPerCall,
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
  try {
    const result = await executePromptTask(agentId, {
      taskId: `${params.missionId}:planner:feedback-disposition:${Date.now()}`,
      type: 'planning',
      prompt: taskPrompt,
      phaseId: 'planning',
      context: { isRetry: params.isRetry === true, isResume: params.isResume === true },
      executionPolicy: { ...PLANNER_EXECUTION_POLICY, maxBrainCalls: 1, maxActions: 0 },
    });
    const normalized = result.output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    const decision = JSON.parse(normalized) as { disposition?: string; reason?: string; taskId?: string; response?: string };
    const disposition = decision.disposition;
    if (
      disposition === 'load_existing'
      || disposition === 'retry_task'
      || disposition === 'regenerate_plan'
      || disposition === 'direct_response'
    ) {
      const reason = typeof decision.reason === 'string' && decision.reason.trim()
        ? decision.reason.trim()
        : `Planner selected ${disposition}`;
      await context.emitMonologue({
        agentRole: 'planner',
        phaseId: 'planning',
        thought: `Feedback disposition reasoning: ${reason}`,
        text: sanitizeAgentMessage(
          disposition === 'regenerate_plan'
            ? `A fresh plan is needed: ${reason}`
            : disposition === 'retry_task'
              ? `A task-level correction is sufficient: ${reason}`
              : disposition === 'direct_response'
                ? `No mission work is needed; responding directly: ${reason}`
                : `The existing plan remains appropriate: ${reason}`,
          'Mission Planner is working on the mission.',
        ).text,
        data: { decision: disposition, reason, taskId: decision.taskId },
      });
      return {
        loadExisting: disposition === 'load_existing' || disposition === 'retry_task',
        plan: disposition === 'load_existing' || disposition === 'retry_task' ? candidate || undefined : undefined,
        disposition,
        taskId: typeof decision.taskId === 'string' ? decision.taskId : undefined,
        response: typeof decision.response === 'string' ? decision.response : undefined,
        reason,
      };
    }
    throw new Error(`Planner returned an invalid feedback disposition: ${String(decision.disposition)}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(
      {
        missionId: params.missionId,
        brainModelSelectionExhausted: message.includes(BRAIN_MODEL_SELECTION_EXHAUSTED),
        brainModelSelectionRetry: message.includes(BRAIN_MODEL_SELECTION_RETRY),
        error: message,
      },
      'LLM feedback disposition failed; no deterministic mission-routing fallback will be used',
    );
    throw error instanceof Error
      ? error
      : new Error(`Planner could not decide the feedback disposition for mission ${params.missionId}`);
  }
}

async function tryExistingAgentById(
  context: GetOrCreateAgentContext,
  agentId: string,
  agentRole: string,
  cacheKey: string,
): Promise<string | undefined> {
  try {
    const existing = await context.agentApi.api<AgentDefinition>(
      context.agentApi.missionAgentPath(agentId)
    );
    if (existing.id) {
      assertToolAccessFor(context, existing, agentRole);
      await context.agentApi.api(context.agentApi.missionAgentPath(agentId, 'start'), { method: 'POST' });
      context.agentCache.set(cacheKey, agentId);
      return agentId;
    }
  } catch (error) {
    if (!(error instanceof MissionAgentRuntimeApiError) || error.status !== 404) {
      throw error;
    }
  }
  return undefined;
}

async function tryExistingAgentByAlias(
  context: GetOrCreateAgentContext,
  agentRole: string,
  cacheKey: string,
): Promise<string | undefined> {
  try {
    const agents = extractMissionAgents(await context.agentApi.api<unknown>(context.agentApi.missionAgentsPath()));
    const existingAlias = agents.find((agent) => {
      const roleValues = [
        agent.metadata.agentRole,
        agent.type,
        agent.name,
      ].filter((value): value is string => typeof value === 'string');
      return roleValues.some((role) => missionAgentRoleKey(role) === cacheKey);
    });
    if (existingAlias) {
      assertToolAccessFor(context, existingAlias, agentRole);
      await context.agentApi.api(context.agentApi.missionAgentPath(existingAlias.id, 'start'), { method: 'POST' });
      context.agentCache.set(cacheKey, existingAlias.id);
      return existingAlias.id;
    }
  } catch (error) {
    if (!(error instanceof MissionAgentRuntimeApiError) || error.status !== 404) {
      throw error;
    }
  }
  return undefined;
}

function missionAgentDefinition(
  context: GetOrCreateAgentContext,
  agentId: string,
  agentRole: string,
  systemPrompt: string,
): AgentDefinition {
  const roleLabel = missionAgentRoleLabel(agentRole);
  const toolAccess = resolveToolAccessFor(context, agentRole);
  return {
    id: agentId,
    tenantId: context.tenantId,
    name: `${roleLabel} Agent`,
    description: `Dynamic agent for role: ${roleLabel} in mission ${context.missionId}`,
    type: roleLabel,
    systemPrompt,
    tools: toolAccess.tools,
    ...(toolAccess.policy ? { toolPolicy: toolAccess.policy } : {}),
    metadata: {
      missionId: context.missionId,
      agentRole: roleLabel,
      ...(context.entityId ? { entityId: context.entityId } : {}),
      ...(context.assistantId ? { assistantId: context.assistantId } : {}),
      ...(context.createdBy ? { createdBy: context.createdBy } : {}),
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

export async function getOrCreateAgent(agentRole: string, systemPrompt: string, context: GetOrCreateAgentContext): Promise<string> {
  const cacheKey = missionAgentRoleKey(agentRole);
  if (context.agentCache.has(cacheKey)) {
    return context.agentCache.get(cacheKey)!;
  }
  const missionRetryCount = context.missionRetryCount ?? 0;
  const retryScope = cacheKey === 'mission-evaluator' && missionRetryCount > 0
    ? `-retry-${missionRetryCount}`
    : '';
  const agentId = `agent-${context.missionId}-${cacheKey}${retryScope}`;
  const byId = await tryExistingAgentById(context, agentId, agentRole, cacheKey);
  if (byId) return byId;
  const byAlias = await tryExistingAgentByAlias(context, agentRole, cacheKey);
  if (byAlias) return byAlias;
  const definition = missionAgentDefinition(context, agentId, agentRole, systemPrompt);
  await context.agentApi.api(context.agentApi.missionAgentsPath(), { method: 'POST', body: JSON.stringify(definition) });
  await context.agentApi.api(context.agentApi.missionAgentPath(agentId, 'start'), { method: 'POST' });
  context.agentCache.set(cacheKey, agentId);
  return agentId;
}

export function getAgentIdForRole(agentRole: string, agentCache: Map<string, string>, missionId?: string): string {
  const cacheKey = missionAgentRoleKey(agentRole);
  return agentCache.get(cacheKey) || (missionId ? `agent-${missionId}-${cacheKey}` : cacheKey);
}
