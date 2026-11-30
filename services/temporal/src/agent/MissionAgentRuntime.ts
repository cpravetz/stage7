import { logger } from '@stage7/shared';
import {
  BRAIN_MODEL_SELECTION_EXHAUSTED,
  BRAIN_MODEL_SELECTION_RETRY,
  BRAIN_OPTIMIZE_FOR_CONTEXT_KEY,
  BRAIN_ROUTING_SESSION_CONTEXT_KEY,
  AgentDefinition,
  AgentState,
  AgentTask,
  AgentCollaboration,
  AgentExecutionPolicy,
  AgentToolPolicy,
  DEFAULT_AGENT_EXECUTION_POLICY,
  MissionArtifact,
  MissionArtifactSchema,
  reportBrainComplaint as reportComplaintToBrain,
  sanitizeAgentMessage,
  sanitizeAgentMessageList,
  isAgentConversationPayload,
} from '@stage7/shared';
import { Plan, Phase, Task } from '@stage7/shared';
import { z } from 'zod';
import { randomBytes } from 'crypto';
import { BrainClient, BrainValidationError } from '../brain/BrainClient';
import { AgentApi } from './AgentApi';
import { invalidExpectedArtifacts, parseAgentTaskResult, parseActionReceiptsLenient, parseArtifactsLenient, warnExpectedArtifacts, withActionReceiptArtifactLenient } from './TaskResultParser';
import { parseInterruption as parseTaskInterruption } from './TaskInterruption';
import { applyRuntimeTaskRequirements } from './TaskRequirements';
import { missionAgentRoleKey, missionAgentRoleLabel, MissionAgentRuntimeApiError } from './AgentRuntimeConfig';
import { buildTaskPrompt } from './TaskPromptBuilder';
import { missionExecutionEvidenceGaps } from '../types/workflow';
import type { CompletedTaskSummary, MissionPendingInteraction } from '../types/workflow';
import {
  PlannerCompletionRequest,
  PlannerProgressReporter,
  PLANNER_EXECUTION_POLICY,
  PLANNER_SYSTEM_PROMPT,
  generateValidPlan,
  missionTaskDependencyIssues,
} from '../planner/MissionPlanner';

/** Complexity values a task may declare (shared TaskSchema.estimatedComplexity). */
const COMPLEXITY_VALUES = ['low', 'medium', 'high'] as const;
/** Model-selection criteria a task may declare (shared TaskSchema.selectionCriteria). */
const CRITERIA_VALUES = ['cost', 'speed', 'accuracy', 'creativity'] as const;

/**
 * Resolves the Brain routing criterion for a task: an explicit
 * `selectionCriteria` always wins; otherwise `estimatedComplexity` maps to a
 * default (high → accuracy where measured success-rate weighting pays off,
 * medium/low → cost). Tasks from plans persisted before these fields existed
 * route as cost.
 */
export function resolveTaskOptimizeFor(task: Pick<Task, 'estimatedComplexity' | 'selectionCriteria'>): (typeof CRITERIA_VALUES)[number] {
  if (task.selectionCriteria && (CRITERIA_VALUES as readonly string[]).includes(task.selectionCriteria)) {
    return task.selectionCriteria;
  }
  return task.estimatedComplexity === 'high' ? 'accuracy' : 'cost';
}

/**
 * Stable agent identities used across all mission control activities.
 * Each role has a human-readable name, a stable agentId prefix, and a role key.
 */
export const MISSION_AGENT_ROLES = {
  planner: { agentIdPrefix: 'planner', agentName: 'Mission Planner', agentRole: 'planner' },
  'mission-director': { agentIdPrefix: 'mission-director', agentName: 'Mission Director', agentRole: 'mission-director' },
  'phase-reviewer': { agentIdPrefix: 'phase-reviewer', agentName: 'Phase Reviewer', agentRole: 'phase-reviewer' },
  'mission-evaluator': { agentIdPrefix: 'mission-evaluator', agentName: 'Mission Evaluator', agentRole: 'mission-evaluator' },
  executor: { agentIdPrefix: 'mission-executor', agentName: 'Mission Executor', agentRole: 'mission-executor' },
} as const;

export type MissionAgentRoleKey = keyof typeof MISSION_AGENT_ROLES;

export function resolveAgentIdentity(role: string): { agentIdPrefix: string; agentName: string; agentRole: string } {
  const key = missionAgentRoleKey(role);
  const known = MISSION_AGENT_ROLES[key as MissionAgentRoleKey]
    || Object.values(MISSION_AGENT_ROLES).find((entry) => missionAgentRoleKey(entry.agentRole) === key);
  if (known) return { ...known };
  return { agentIdPrefix: key, agentName: missionAgentRoleLabel(role), agentRole: key };
}

const TASK_SELECTOR_SYSTEM_PROMPT = `You are the mission task selector. Select the single best next task from the supplied ready tasks, using the mission goal, phase goal, and completed task IDs. You may not select a task that is not listed as ready, add tasks, or change task instructions. Return only JSON in the form {"taskId":"<ready-task-id>"}.`;
const TASK_SELECTOR_EXECUTION_POLICY: AgentExecutionPolicy = {
  ...DEFAULT_AGENT_EXECUTION_POLICY,
  maxBrainCalls: 2,
  maxActions: 0,
  maxCompletionTokens: 512,
  maxCompletionTokensPerCall: 256,
  maxDelegations: 0,
};
const PHASE_REVIEW_SYSTEM_PROMPT = `You are a critical phase reviewer. Compare completed task outputs and artifacts with the mission goal and phase goal. Only observed results and artifacts count as evidence; plans and proposed actions are not evidence that work occurred. Do not mark a phase complete just because its tasks ran. If the phase goal is satisfied, return {"satisfied":true,"gaps":[],"followUpTask":null}. Otherwise identify concrete unmet outcomes and propose exactly one focused follow-up task that can address a gap. Describe only the outcome the Agent must achieve; never prescribe tools, providers, integrations, credentials, implementation steps, or user questions. Do not repeat successfully completed side effects or change a requested identifier. Never request a fabricated receipt or evidence artifact to stand in for an action; actual tool results are recorded internally as system-action-receipts.json. If a required input from an earlier task is missing, make the follow-up retrieve it from that task's Agent or redo the source task. The follow-up systemPrompt must name each prerequisite task ID and identify the specific output, artifact, or receipt it consumes. Keep the follow-up strictly within the stated mission goal and phase goal: do not introduce unrelated domains, analysis, or requirements the user did not request. Do not propose creating or redesigning design documents, specifications, plans, or substitute artifacts to recover from an execution or system failure; if an action failed or a system/tool error occurred, the gap must describe the failed outcome or blocker and the follow-up must focus on accomplishing the requested outcome or obtaining a concrete verification, with expectedArtifacts=[] unless the mission goal explicitly requires a deliverable file that is still missing. Scope expectedArtifacts to only the concrete deliverables needed to close the cited gap in this step (prefer 1-3 artifacts, not a full downstream bundle); require only artifacts that can be produced from available prerequisite outputs. Return exactly one JSON object; do not include explanations, plans, tool actions, or Markdown fences.`;
const PHASE_REVIEW_EXECUTION_POLICY: AgentExecutionPolicy = {
  ...DEFAULT_AGENT_EXECUTION_POLICY,
  maxBrainCalls: 4,
  maxActions: 0,
  maxCompletionTokens: 4_096,
  maxCompletionTokensPerCall: 2_048,
  maxDelegations: 0,
};
const MISSION_COMPLETION_REVIEWER_SYSTEM_PROMPT = `You are an objective mission-completion reviewer. Determine whether the observed task outputs and artifacts satisfy the original mission goal. Treat each task's requiredActions and requiresExternalAction flag as evidence requirements; system-action-receipts.json is the internal record of actual tool results and is not a user deliverable. Every required action must have a matching receipt with its required outcome, and an external operation requires a successful receipt from an actual tool invocation. Failed receipts do not support success, and claimed results that contradict receipts are gaps. Later verified recovery evidence can satisfy an original requirement despite an earlier failed attempt; do not report an earlier failure as an outstanding gap when the same requirement has subsequently been verified. An uncertain side effect remains a blocker until reconciled, and a completed status alone is not proof. A receipt whose toolId is "__list_tools" proves only that the tool catalog was inspected; a tool name appearing in its content does not prove that tool was invoked or that its action succeeded. For every unmet requirement, name the exact task ID, state the missing/failed requirement, and cite observed receipt or artifact evidence, not prior Agent claims. Never ask an Agent to fabricate a receipt artifact to stand in for a missing tool result. Never use generic gaps or repeat the mission goal as the reason. Return exactly one JSON object with {"satisfied":true,"gaps":[]} or {"satisfied":false,"gaps":["task-specific explanation"]}. Never infer success from a task merely being marked complete. Do not include explanations, Markdown fences, or any text outside the JSON object.`;
const MISSION_COMPLETION_REVIEW_EXECUTION_POLICY: AgentExecutionPolicy = {
  ...DEFAULT_AGENT_EXECUTION_POLICY,
  maxBrainCalls: 3,
  maxActions: 0,
  maxCompletionTokens: 3_072,
  maxCompletionTokensPerCall: 1_024,
  maxDelegations: 0,
};
export const MISSION_TASK_EXECUTION_POLICY: AgentExecutionPolicy = {
  ...DEFAULT_AGENT_EXECUTION_POLICY,
  maxBrainCalls: Number.MAX_SAFE_INTEGER,
  maxActions: 16,
  maxCompletionTokens: 49_152,
  maxCompletionTokensPerCall: 2_048,
  maxDelegations: 3,
};
const MAX_SAFE_AGENT_TASK_RETRIES = 1;
const MAX_TASK_SELECTION_ATTEMPTS = 3;
const MAX_PHASE_REVIEW_ATTEMPTS = 3;
const MAX_COMPLETION_REVIEW_ATTEMPTS = 3;
const MAX_AGENT_TASK_WAIT_MS = 2 * 60 * 60 * 1_000;

function extractMissionAgents(value: unknown): AgentDefinition[] {
  const entries = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && !Array.isArray(value)
      && Array.isArray((value as Record<string, unknown>).agents)
      ? (value as { agents: unknown[] }).agents
      : [];
  return entries.filter((entry): entry is AgentDefinition => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const agent = entry as Record<string, unknown>;
    return typeof agent.id === 'string'
      && typeof agent.tenantId === 'string'
      && typeof agent.name === 'string'
      && typeof agent.description === 'string'
      && typeof agent.type === 'string'
      && typeof agent.systemPrompt === 'string'
      && Array.isArray(agent.tools)
      && agent.tools.every((tool) => typeof tool === 'string')
      && !!agent.metadata
      && typeof agent.metadata === 'object'
      && !Array.isArray(agent.metadata)
      && typeof agent.createdAt === 'string'
      && typeof agent.updatedAt === 'string';
  });
}

export interface MissionPhaseReview {
  satisfied: boolean;
  gaps: string[];
  followUpTask?: {
    title: string;
    description: string;
    agentRole: string;
    systemPrompt: string;
    expectedArtifacts: string[];
    requiredActions?: NonNullable<Task['requiredActions']>;
  };
}

export interface AppliedPhaseReview {
  plan: Plan;
  phase: Phase;
  satisfied: boolean;
  gaps: string[];
  amendment?: Task;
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

export interface MissionAgentConfig {
  missionId: string;
  tenantId: string;
  metadata?: Record<string, unknown>;
  broadcast?: (event: { type: string; missionId: string; timestamp: number; data?: any }) => Promise<void>;
  agentRuntimeUrl?: string;
}

interface MissionAgentToolGrant extends AgentToolPolicy {
  tools?: string[];
}

function parseMissionAgentToolPolicies(value: unknown): Map<string, MissionAgentToolGrant> {
  if (value === undefined) return new Map();
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('metadata.agentToolPolicies must be an object keyed by Agent role or "*"');
  }

  const policies = new Map<string, MissionAgentToolGrant>();
  for (const [rawRole, rawPolicy] of Object.entries(value)) {
    const role = rawRole.trim().toLowerCase();
    if (role !== '*' && !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(role)) {
      throw new Error(`metadata.agentToolPolicies contains invalid Agent role '${rawRole}'`);
    }
    if (policies.has(role)) {
      throw new Error(`metadata.agentToolPolicies contains duplicate normalized Agent role '${role}'`);
    }
    if (!rawPolicy || typeof rawPolicy !== 'object' || Array.isArray(rawPolicy)) {
      throw new Error(`metadata.agentToolPolicies.${rawRole} must be an object`);
    }

    const policy = rawPolicy as Record<string, unknown>;
    const unknownFields = Object.keys(policy).filter((key) => key !== 'mode' && key !== 'tools');
    if (unknownFields.length > 0) {
      throw new Error(`metadata.agentToolPolicies.${rawRole} contains unsupported field '${unknownFields[0]}'`);
    }
    if (policy.mode === 'all') {
      if (policy.tools !== undefined && (!Array.isArray(policy.tools) || policy.tools.length > 0)) {
        throw new Error(`metadata.agentToolPolicies.${rawRole}.tools must be omitted or empty when mode is 'all'`);
      }
      policies.set(role, { mode: 'all' });
      continue;
    }
    if (policy.mode !== 'allowlist' || !Array.isArray(policy.tools) || policy.tools.length > 100) {
      throw new Error(`metadata.agentToolPolicies.${rawRole} must define mode 'all' or an allowlist of at most 100 tool IDs`);
    }
    const tools = policy.tools.map((tool) => typeof tool === 'string' ? tool.trim() : '');
    if (tools.some((tool) => !tool) || new Set(tools).size !== tools.length) {
      throw new Error(`metadata.agentToolPolicies.${rawRole}.tools must contain unique, non-empty tool IDs`);
    }
    policies.set(role, { mode: 'allowlist', tools });
  }
  return policies;
}

export interface TaskExecutionResult {
  output: string;
  incompleteReason?: string;
  artifacts: MissionArtifact[];
  actionReceipts?: Array<{
    toolId: string;
    isError: boolean;
    content: string;
    outcome: 'success' | 'failure' | 'denied' | 'question_asked' | 'permission_required';
    actionKey?: string;
    executionId?: string;
    operation?: string;
    providerRequestId?: string;
    binding?: Record<string, unknown>;
    fallbackForToolId?: string;
    resolvedToolId?: string;
    reconciliation?: Record<string, unknown>;
    outcomeKnown?: boolean;
    [key: string]: unknown;
  }>;
  interruption?: Pick<MissionPendingInteraction, 'kind' | 'question' | 'credentialRequest' | 'requestId' | 'permission'>;
  tokensUsed: number;
  model?: string;
  provider?: string;
  requestId?: string;
  reasoning?: string;
  runMetrics?: {
    startedAtMs: number;
    completedAtMs?: number;
    wallMs?: number;
    brainCalls: number;
    toolCalls: number;
    delegations: number;
    retries: number;
    pauses: number;
    stalledTurns: number;
    uncertainEffects: number;
  };
}

export interface PromptTaskRequest {
  taskId: string;
  type: string;
  prompt: string;
  phaseId?: string;
  expectedArtifacts?: string[];
  requiredActions?: NonNullable<Task['requiredActions']>;
  requiresExternalAction?: boolean;
  context?: Record<string, unknown>;
  requireCompletedReceipt?: boolean;
  executionPolicy?: AgentExecutionPolicy;
  retryGuidance?: string;
}

export class MissionAgentRuntime {
  private missionId: string;
  private tenantId: string;
  /** Mission creator, stamped onto agents so brain calls attribute spend (OD-5). */
  private createdBy?: string;
  private readonly agentApi: AgentApi;
  private broadcast: MissionAgentConfig['broadcast'];
  private agentToolPolicies: Map<string, MissionAgentToolGrant>;
  private missionRetryCount: number;
  private entityId?: string;
  private assistantId?: string;
  private agentCache: Map<string, string> = new Map(); // agentRole -> agentId
  private taskAgentMap: Map<string, string> = new Map(); // taskId -> agentId
  private brainClient: BrainClient;

  /**
   * Emit an agent-attributed monologue/thought event so every control decision
   * (planning, directing, reviewing, recovering, completing) is visible in the
   * mission reasoning trace instead of being a silent orchestration decision.
   */
  async emitMonologue(params: {
    agentRole: string;
    thought: string;
    text?: string;
    taskId?: string;
    phaseId?: string;
    kind?: string;
    data?: Record<string, unknown>;
  }): Promise<void> {
    if (!this.broadcast) return;
    const identity = resolveAgentIdentity(params.agentRole);
    const text = sanitizeAgentMessage(
      params.text || params.thought,
      `${identity.agentName} is working on the mission.`,
    ).text;
    await this.broadcast({
      type: 'monologue',
      missionId: this.missionId,
      timestamp: Date.now(),
      data: {
        agentId: this.getAgentIdForRole(params.agentRole),
        agentName: identity.agentName,
        agentRole: identity.agentRole,
        ...(params.phaseId ? { phaseId: params.phaseId } : {}),
        ...(params.taskId ? { taskId: params.taskId } : {}),
        thought: params.thought,
        text,
        ...(params.kind ? { kind: params.kind } : {}),
        ...(params.data || {}),
      },
    });
  }


  constructor(config: MissionAgentConfig) {
    this.missionId = config.missionId;
    this.tenantId = config.tenantId;
    this.agentApi = new AgentApi({ missionId: config.missionId, agentRuntimeUrl: config.agentRuntimeUrl });
    this.broadcast = config.broadcast || (async () => {});
    this.agentToolPolicies = parseMissionAgentToolPolicies(config.metadata?.agentToolPolicies);
    this.entityId = typeof config.metadata?.entityId === 'string' ? config.metadata.entityId : undefined;
    this.assistantId = typeof config.metadata?.assistantId === 'string' ? config.metadata.assistantId : undefined;
    this.createdBy = typeof config.metadata?.createdBy === 'string' && config.metadata.createdBy.trim()
      ? config.metadata.createdBy.trim()
      : undefined;
    const retryCount = config.metadata?.retryCount;
    if (
      retryCount !== undefined
      && (typeof retryCount !== 'number' || !Number.isSafeInteger(retryCount) || retryCount < 0)
    ) {
      throw new Error('metadata.retryCount must be a non-negative safe integer');
    }
    this.missionRetryCount = typeof retryCount === 'number' ? retryCount : 0;
    this.brainClient = new BrainClient(this.createBrainAdapter());
  }

  private async reportBrainComplaint(requestId: string | undefined, reason: string): Promise<void> {
    await reportComplaintToBrain({ requestId, reason, missionId: this.missionId });
  }

  /**
   * @deprecated Brain is stateless cognition on demand; prefer BrainClient directly.
   * Planner is a mode of thinking, not a separate agent.
   */
  async registerPlannerAgent(systemPrompt: string): Promise<string> {
    const retryScope = this.missionRetryCount > 0 ? `-retry-${this.missionRetryCount}` : '';
    const agentId = `agent-${this.missionId}-planner${retryScope}`;
    if (this.agentCache.has('planner')) return this.agentCache.get('planner')!;

    try {
      const existing = await this.agentApi.api<AgentDefinition>(this.agentApi.missionAgentPath(agentId));
      if (existing.id) {
        this.assertToolAccess(existing, 'planner');
        await this.agentApi.api(this.agentApi.missionAgentPath(agentId, 'start'), { method: 'POST' });
        this.agentCache.set('planner', agentId);
        return agentId;
      }
    } catch (error) {
      if (!(error instanceof MissionAgentRuntimeApiError) || error.status !== 404) {
        throw error;
      }
    }

    const toolAccess = this.resolveToolAccess('planner');
    const identity = resolveAgentIdentity('planner');
    const definition: AgentDefinition = {
      id: agentId,
      tenantId: this.tenantId,
      name: identity.agentName,
      description: `Planner agent for mission ${this.missionId}`,
      type: identity.agentRole,
      systemPrompt,
      tools: toolAccess.tools,
      ...(toolAccess.policy ? { toolPolicy: toolAccess.policy } : {}),
      metadata: { missionId: this.missionId, agentRole: identity.agentRole, ...(this.createdBy ? { createdBy: this.createdBy } : {}) },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await this.agentApi.api(this.agentApi.missionAgentsPath(), { method: 'POST', body: JSON.stringify(definition) });
    await this.agentApi.api(this.agentApi.missionAgentPath(agentId, 'start'), { method: 'POST' });
    this.agentCache.set('planner', agentId);
    return agentId;
  }

  /**
   * The Mission Planner evaluates whether an existing persisted plan can be
   * loaded/reused for this mission, retry, or resume. This is an explicit agent
   * thought: "Can I load an existing plan or do I need to create a new one?"
   * The decision and its reasoning are broadcast as an attributed monologue so
   * the UI can render the planner's rationale instead of a silent reuse.
   */
  async evaluatePlanLoad(params: {
    missionId: string;
    prompt: string;
    context?: Record<string, unknown>;
    existingPlan?: Plan | null;
    isRetry?: boolean;
    isResume?: boolean;
    checkpointPlan?: Plan | null;
  }): Promise<{ loadExisting: boolean; plan?: Plan; reason: string; taskId?: string; response?: string; disposition: 'load_existing' | 'regenerate_plan' | 'retry_task' | 'direct_response' }> {
    const candidate = params.existingPlan || params.checkpointPlan;
    const agentId = await this.registerPlannerAgent(PLANNER_SYSTEM_PROMPT);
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
    try {
      const result = await this.executePromptTask(agentId, {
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
        await this.emitMonologue({
          agentRole: 'planner',
          phaseId: 'planning',
          thought: `Feedback disposition reasoning: ${reason}`,
          text: disposition === 'regenerate_plan'
            ? `A fresh plan is needed: ${reason}`
            : disposition === 'retry_task'
              ? `A task-level correction is sufficient: ${reason}`
              : disposition === 'direct_response'
                ? `No mission work is needed; responding directly: ${reason}`
                : `The existing plan remains appropriate: ${reason}`,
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
      logger.error(
        { missionId: params.missionId, error: error instanceof Error ? error.message : String(error) },
        'LLM feedback disposition failed; no deterministic mission-routing fallback will be used',
      );
      throw error instanceof Error
        ? error
        : new Error(`Planner could not decide the feedback disposition for mission ${params.missionId}`);
    }
  }

  async generatePlan(
    prompt: string,
    context?: Record<string, unknown>,
    onProgress?: PlannerProgressReporter,
  ): Promise<Plan> {
    const agentId = await this.registerPlannerAgent(PLANNER_SYSTEM_PROMPT);
    let responseRequestId: string | undefined;
    await this.emitMonologue({
      agentRole: 'planner',
      phaseId: 'planning',
      thought: `Planning mission: ${prompt.slice(0, 200)}. I will generate a new plan for this goal.`,
      text: `Planning mission: ${prompt.slice(0, 200)}. I will generate a new plan for this goal.`,
    });
    return generateValidPlan(prompt, context, this.missionId, async (request: PlannerCompletionRequest) => {
      const result = await this.executePromptTask(agentId, {
        taskId: `${this.missionId}:planner${this.missionRetryCount > 0 ? `:retry-${this.missionRetryCount}` : ''}:attempt-${request.attempt}`,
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
        await this.emitMonologue({
          agentRole: 'planner',
          phaseId: 'planning',
          taskId: request.attempt ? `${this.missionId}:planner:attempt-${request.attempt}` : undefined,
          thought: result.reasoning,
          text: result.reasoning,
        });
      }
      return result.output;
    }, async (reason) => {
      await this.reportBrainComplaint(
        responseRequestId,
        `Mission planner validation failed: ${reason}`,
      );
      await this.emitMonologue({
        agentRole: 'planner',
        phaseId: 'planning',
        thought: `Planner validation rejected an attempt: ${reason}. I will request a corrected plan.`,
        text: `Planner validation rejected an attempt: ${reason}. I will request a corrected plan.`,
      });
    }, async (progress) => {
      await onProgress?.(progress);
      await this.emitMonologue({
        agentRole: 'planner',
        phaseId: 'planning',
        thought: `Planner attempt ${progress.attempt} ${progress.status}: ${progress.reason}`,
        text: `Planner attempt ${progress.attempt} ${progress.status}: ${progress.reason}`,
        data: { attempt: progress.attempt, status: progress.status, reason: progress.reason, transient: progress.transient },
      });
    });
  }

  async selectNextTask(
    missionGoal: string,
    plan: Plan,
    phase: Phase,
    completedTaskIds: string[],
    completedTaskSummaries: CompletedTaskSummary[] = [],
  ): Promise<Task> {
    const completed = new Set(completedTaskIds);
    const readyTasks = phase.tasks.filter((task) =>
      !completed.has(task.id)
      && (task.dependsOnTaskIds || []).every((dependencyId) => completed.has(dependencyId)),
    );
    if (readyTasks.length === 0) {
      throw new Error(`Mission task selector found no ready tasks in phase ${phase.id}`);
    }

    const completedInPhase = phase.tasks.filter((task) => completed.has(task.id)).length;
    const selectionIndex = completedInPhase + 1;
    const routingSessionId = `${this.missionId}:task-selection:${phase.id}:${selectionIndex}`;
    const agentId = await this.getOrCreateAgent('mission-director', TASK_SELECTOR_SYSTEM_PROMPT);
    await this.emitMonologue({
      agentRole: 'mission-director',
      phaseId: phase.id,
      thought: `Which task should run next in phase "${phase.name}"? ${readyTasks.length} task(s) are dependency-ready: ${readyTasks.map((t) => t.id).join(', ')}. I will ask the task selector to choose the single best next task using the mission goal, phase goal, and completed task outputs.`,
      text: `Selecting next task for phase "${phase.name}" from ${readyTasks.length} ready task(s).`,
      data: { readyTaskIds: readyTasks.map((t) => t.id) },
    });
    const selectionContext = JSON.stringify({
      missionGoal,
      planSummary: plan.summary,
      phase: { id: phase.id, name: phase.name, goal: phase.goal },
      completedTaskIds,
      completedTaskSummaries: completedTaskSummaries.slice(-10).map((summary) => ({
        taskId: summary.taskId,
        output: summary.output.slice(0, 1_200),
        artifactNames: summary.artifactNames.slice(0, 20),
        artifacts: (summary.artifacts || []).map((a: any) => ({ name: a.name, type: a.type, content: (a.content || '').split(/\n\s*\n/)[0].split(/\s+/).slice(0, 100).join(' ') })),
      })),
      readyTasks: readyTasks.map(({ id, title, description, agentRole }) => ({
        id,
        title,
        description,
        agentRole,
      })),
    });
    let previousResponse = '';
    let validationIssue = '';

    for (let attempt = 1; attempt <= MAX_TASK_SELECTION_ATTEMPTS; attempt++) {
      const repair = attempt === 1
        ? ''
        : `\n\nYour previous response was rejected: ${validationIssue}\nPrevious response: ${previousResponse.slice(0, 2_000)}\nReturn a corrected JSON object selecting one of the currently ready task IDs.`;
      let output: string;
      let responseRequestId: string | undefined;
      try {
        const result = await this.executePromptTask(agentId, {
          taskId: `${this.missionId}:${phase.id}:selector-${selectionIndex}:attempt-${attempt}`,
          type: 'task-selection',
          prompt: `Select the next task for this mission phase.\n\n${selectionContext}${repair}`,
          phaseId: phase.id,
          context: {
            selectionAttempt: attempt,
            [BRAIN_ROUTING_SESSION_CONTEXT_KEY]: routingSessionId,
          },
          executionPolicy: TASK_SELECTOR_EXECUTION_POLICY,
        });
        output = result.output;
        responseRequestId = result.requestId;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes(BRAIN_MODEL_SELECTION_EXHAUSTED)) {
          throw new Error(`Unable to select the next task in phase ${phase.id}: Brain exhausted every eligible model. ${message}`);
        }
        if (message.includes(BRAIN_MODEL_SELECTION_RETRY)) {
          throw new Error(
            `Brain routing did not complete task selection in phase ${phase.id}; the Agent Runtime already exhausted its in-task routing retries. ${message}`,
          );
        }
        throw new Error(`Mission task selection failed in phase ${phase.id}: ${message}`);
      }

      previousResponse = output;
      try {
        const normalized = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        const parsed = JSON.parse(normalized) as { taskId?: unknown };
        const selectedTask = typeof parsed.taskId === 'string'
          ? readyTasks.find((task) => task.id === parsed.taskId)
          : undefined;
        if (selectedTask) {
          await this.emitMonologue({
            agentRole: 'mission-director',
            phaseId: phase.id,
            thought: `Task selection complete. I chose "${selectedTask.id}" (${selectedTask.title}) to run next in phase "${phase.name}". The selector picked this task because it is dependency-ready and best advances the phase goal given the completed task outputs.`,
            text: `Selected task "${selectedTask.title}" to run next.`,
            data: { selectedTaskId: selectedTask.id, selectedTaskTitle: selectedTask.title },
          });
          return selectedTask;
        }
        validationIssue = 'taskId must identify one of the ready tasks provided';
      } catch (error) {
        validationIssue = `response must be valid JSON: ${error instanceof Error ? error.message : String(error)}`;
      }
      await this.reportBrainComplaint(
        responseRequestId,
        `Mission task-selection validation failed: ${validationIssue}`,
      );
    }
    throw new Error(
      `Mission task selection could not return a ready task after ${MAX_TASK_SELECTION_ATTEMPTS} attempts. Last validation issue: ${validationIssue}`,
    );
  }

  async reviewPhase(
    missionGoal: string,
    plan: Plan,
    phase: Phase,
    completedTaskSummaries: CompletedTaskSummary[],
    reviewIndex: number,
  ): Promise<MissionPhaseReview> {
    const retryScope = this.missionRetryCount > 0 ? `:retry-${this.missionRetryCount}` : '';
    const routingSessionId = `${this.missionId}:phase-review:${phase.id}:${reviewIndex}${retryScope}`;
    const agentId = await this.getOrCreateAgent('phase-reviewer', PHASE_REVIEW_SYSTEM_PROMPT);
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
        const result = await this.executePromptTask(agentId, {
          taskId: `${this.missionId}:${phase.id}:review-${reviewIndex}${retryScope}:attempt-${attempt}`,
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
        if (message.includes(BRAIN_MODEL_SELECTION_EXHAUSTED)) {
          throw new Error(`Unable to review phase ${phase.id}: Brain exhausted every eligible model. ${message}`);
        }
        if (message.includes(BRAIN_MODEL_SELECTION_RETRY)) {
          throw new Error(
            `Brain routing did not complete phase review for ${phase.id}; the Agent Runtime already exhausted its in-task routing retries. ${message}`,
          );
        }
        throw new Error(`Mission phase review failed for ${phase.id}: ${message}`);
      }

      previousResponse = output;
      let value: unknown;
      try {
        const normalized = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        value = JSON.parse(normalized);
      } catch (error) {
        validationIssue = `response must be valid JSON: ${error instanceof Error ? error.message : String(error)}`;
        await this.reportBrainComplaint(
          responseRequestId,
          `Mission phase-review validation failed: ${validationIssue}`,
        );
        continue;
      }

      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        validationIssue = 'response must be a JSON object';
        await this.reportBrainComplaint(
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
        await this.reportBrainComplaint(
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
          await this.reportBrainComplaint(
            responseRequestId,
            `Mission phase-review validation failed: ${validationIssue}`,
          );
          continue;
        }
        // Phase Reviewer emits attributed monologue for satisfied review
        await this.emitMonologue({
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
      const gapText = (review.gaps as string[]).map((gap) => gap.trim()).filter(Boolean).join('; ')
        || `The phase "${phase.name}" has not yet been verified as complete.`;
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
          await this.reportBrainComplaint(
            responseRequestId,
            `Mission phase-review validation failed: ${validationIssue}`,
          );
          continue;
        }
      } catch (error) {
        validationIssue = error instanceof Error ? error.message : String(error);
        await this.reportBrainComplaint(
          responseRequestId,
          `Mission phase-review validation failed: ${validationIssue}`,
        );
        continue;
      }
      // Phase Reviewer emits attributed monologue for review with gaps and follow-up task
      const followUpTitle = candidateReview.followUpTask?.title || 'unknown';
      await this.emitMonologue({
        agentRole: 'phase-reviewer',
        phaseId: phase.id,
        thought: `Phase review ${reviewIndex} for "${phase.name}": I identified ${candidateReview.gaps.length} unmet requirement(s): ${candidateReview.gaps.slice(0, 5).join('; ')}. I am proposing a follow-up task "${followUpTitle}" to address these gaps.`,
        text: `Phase review ${reviewIndex}: ${candidateReview.gaps.length} gap(s) found; proposing follow-up task.`,
        data: { reviewIndex, satisfied: false, gaps: candidateReview.gaps, followUpTaskTitle: followUpTitle, phaseId: phase.id, phaseName: phase.name },
      });
      return candidateReview;
    }
    const gap = `Phase review could not produce a valid assessment after ${MAX_PHASE_REVIEW_ATTEMPTS} attempts: ${validationIssue || 'invalid response'}`;
    // Phase Reviewer emits attributed monologue for failed review after max attempts
    await this.emitMonologue({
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

  async reviewMissionCompletion(
    missionGoal: string,
    planSummary: string,
    completedTaskSummaries: CompletedTaskSummary[],
  ): Promise<{ satisfied: boolean; gaps: string[]; verificationFailed?: boolean }> {
    // Fresh routing session per review so repeated completion-review attempts
    // rotate to new models instead of exhausting the per-session exclusion list.
    const routingSessionId = `${this.missionId}:completion-review:${Date.now()}:${randomBytes(4).toString('hex')}`;
    const agentId = await this.getOrCreateAgent(
      'mission-evaluator',
      MISSION_COMPLETION_REVIEWER_SYSTEM_PROMPT,
    );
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
      const retryScope = this.missionRetryCount > 0 ? `:retry-${this.missionRetryCount}` : '';
      let result: TaskExecutionResult;
      try {
        result = await this.executePromptTask(agentId, {
          taskId: `${this.missionId}:review:completion${retryScope}:attempt-${attempt}`,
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
        await this.reportBrainComplaint(
          result.requestId,
          `Mission completion-review validation failed: ${validationIssue}`,
        );
        continue;
      }

      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        validationIssue = 'response must be a JSON object';
        await this.reportBrainComplaint(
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
        await this.reportBrainComplaint(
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
        await this.reportBrainComplaint(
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
        await this.reportBrainComplaint(
          result.requestId,
          `Mission completion-review validation failed: ${validationIssue}`,
        );
        continue;
      }
      // Mission Evaluator emits attributed monologue for completion review
      await this.emitMonologue({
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
    const fallbackGap = `Mission completion could not be verified: the reviewer did not identify a task-specific unmet requirement after ${MAX_COMPLETION_REVIEW_ATTEMPTS} attempts. Check task evidence: ${taskEvidence || 'no completed task evidence was available'}.`;
    // Mission Evaluator emits attributed monologue for failed completion review after max attempts
    await this.emitMonologue({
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

  async getOrCreateAgent(agentRole: string, systemPrompt: string): Promise<string> {
    const roleLabel = missionAgentRoleLabel(agentRole);
    const cacheKey = missionAgentRoleKey(agentRole);
    if (this.agentCache.has(cacheKey)) {
      return this.agentCache.get(cacheKey)!;
    }

    const retryScope = cacheKey === 'mission-evaluator' && this.missionRetryCount > 0
      ? `-retry-${this.missionRetryCount}`
      : '';
    const agentId = `agent-${this.missionId}-${cacheKey}${retryScope}`;
    try {
      const existing = await this.agentApi.api<AgentDefinition>(
        this.agentApi.missionAgentPath(agentId)
      );
      if (existing.id) {
        this.assertToolAccess(existing, agentRole);
        await this.agentApi.api(this.agentApi.missionAgentPath(agentId, 'start'), { method: 'POST' });
        this.agentCache.set(cacheKey, agentId);
        return agentId;
      }
    } catch (error) {
      if (!(error instanceof MissionAgentRuntimeApiError) || error.status !== 404) {
        throw error;
      }
    }

    try {
      const agents = extractMissionAgents(await this.agentApi.api<unknown>(this.agentApi.missionAgentsPath()));
      const existingAlias = agents.find((agent) => {
        const roleValues = [
          agent.metadata.agentRole,
          agent.type,
          agent.name,
        ].filter((value): value is string => typeof value === 'string');
        return roleValues.some((role) => missionAgentRoleKey(role) === cacheKey);
      });
      if (existingAlias) {
        this.assertToolAccess(existingAlias, agentRole);
        await this.agentApi.api(this.agentApi.missionAgentPath(existingAlias.id, 'start'), { method: 'POST' });
        this.agentCache.set(cacheKey, existingAlias.id);
        return existingAlias.id;
      }
    } catch (error) {
      if (!(error instanceof MissionAgentRuntimeApiError) || error.status !== 404) {
        throw error;
      }
    }

    const toolAccess = this.resolveToolAccess(agentRole);
    const definition: AgentDefinition = {
      id: agentId,
      tenantId: this.tenantId,
      name: `${roleLabel} Agent`,
      description: `Dynamic agent for role: ${roleLabel} in mission ${this.missionId}`,
      type: roleLabel,
      systemPrompt,
      tools: toolAccess.tools,
      ...(toolAccess.policy ? { toolPolicy: toolAccess.policy } : {}),
      metadata: {
        missionId: this.missionId,
        agentRole: roleLabel,
        ...(this.entityId ? { entityId: this.entityId } : {}),
        ...(this.assistantId ? { assistantId: this.assistantId } : {}),
        ...(this.createdBy ? { createdBy: this.createdBy } : {}),
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await this.agentApi.api(this.agentApi.missionAgentsPath(), { method: 'POST', body: JSON.stringify(definition) });
    await this.agentApi.api(this.agentApi.missionAgentPath(agentId, 'start'), { method: 'POST' });
    this.agentCache.set(cacheKey, agentId);
    return agentId;
  }

  getAgentIdForRole(agentRole: string): string {
    const cacheKey = missionAgentRoleKey(agentRole);
    return this.agentCache.get(cacheKey) || `agent-${this.missionId}-${cacheKey}`;
  }

  private resolveToolAccess(agentRole: string): { tools: string[]; policy?: AgentToolPolicy } {
    const key = agentRole.trim().toLowerCase();
    const canonicalKey = missionAgentRoleKey(agentRole);
    const grant = this.agentToolPolicies.get(key)
      || this.agentToolPolicies.get(canonicalKey)
      || this.agentToolPolicies.get('*');
    if (!grant) return { tools: [] };
    return {
      tools: grant.mode === 'allowlist' ? [...(grant.tools || [])] : [],
      policy: { mode: grant.mode },
    };
  }

  private assertToolAccess(agent: AgentDefinition, role: string): void {
    const expected = this.resolveToolAccess(role);
    const existingMode = agent.toolPolicy?.mode || 'all';
    const expectedMode = expected.policy?.mode || 'all';
    const existingTools = [...agent.tools].sort();
    const expectedTools = [...expected.tools].sort();
    if (
      existingMode !== expectedMode
      || existingTools.length !== expectedTools.length
      || existingTools.some((tool, index) => tool !== expectedTools[index])
    ) {
      throw new Error(
        `Persisted mission Agent ${agent.id} has a tool policy that differs from metadata.agentToolPolicies`,
      );
    }
  }

  async executeTask(
    agentId: string,
    task: Task,
    phase: Phase,
    plan: Plan,
    requireCompletedReceipt = false,
    executionPolicy?: AgentExecutionPolicy,
    completedTaskSummaries: CompletedTaskSummary[] = [],
    retryGuidance?: string,
    continuation?: { response: string; pendingInteraction: MissionPendingInteraction },
    missionGoal?: string,
    userMessages?: string[],
  ): Promise<TaskExecutionResult> {
    applyRuntimeTaskRequirements(task, missionGoal);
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
        { missionId: this.missionId, taskId: task.id, missingDependencies },
        'Executing task with unavailable completed dependency results; agent must recover or report internal blocker',
      );
    }
    const basePrompt = buildTaskPrompt(task, phase, plan, completedDependencies, missionGoal);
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
    const result = await this.executePromptTask(agentId, {
      taskId: continuation
        ? `${this.missionId}:${phase.id}:${task.id}:resume-${continuation.pendingInteraction.resumeCount + 1}`
        : `${this.missionId}:${phase.id}:${task.id}${userMessages?.length ? `:user-${Date.now()}` : ''}`,
      type: task.agentRole,
      prompt: taskPrompt,
      phaseId: phase.id,
      expectedArtifacts: task.expectedArtifacts || [],
      requiredActions: task.requiredActions || [],
      requiresExternalAction: task.requiresExternalAction === true,
      context: {
        ...(missionGoal ? { missionGoal, taskObjective: `${task.title}\n${task.description}` } : {}),
        missionOwned: true,
        [BRAIN_ROUTING_SESSION_CONTEXT_KEY]: `${this.missionId}:task:${phase.id}:${task.id}`,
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
    const evidenceGaps = missionExecutionEvidenceGaps(
      { ...plan, phases: [{ ...phase, tasks: [task] }] },
      [{ phaseId: phase.id, status: 'completed', tasks: [{ taskId: task.id, status: 'completed', artifacts: result.artifacts, output: result.output }] }],
    );
    // A structured payload (tool manifest, plan, receipt dump) is internal
    // transport, not a task result. Treat it as an incomplete result so the
    // orchestrator retries the task with different guidance instead of
    // recording internal data as the deliverable or showing it to the user.
    const structuredOutput = typeof result.output === 'string'
      && isAgentConversationPayload(result.output);
    const structuredGap = structuredOutput
      ? `Task "${task.title}" (${task.id}) returned internal structured data instead of a user-facing result.`
      : '';
    const incompleteReason = [result.incompleteReason, ...evidenceGaps, structuredGap].filter(Boolean).join(' ');
    return incompleteReason
      ? { ...result, incompleteReason }
      : result;
  }

  async executePromptTask(agentId: string, request: PromptTaskRequest): Promise<TaskExecutionResult> {
    const taskData = {
      taskId: request.taskId,
      type: request.type,
      input: {
        prompt: request.prompt,
        context: {
          ...request.context,
          missionId: this.missionId,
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

    const submitted = await this.agentApi.api<AgentTask>(
      this.agentApi.missionAgentPath(agentId, 'tasks'),
      { method: 'POST', body: JSON.stringify(taskData) }
    );
    this.taskAgentMap.set(submitted.taskId, agentId);

    const executePath = this.agentApi.missionAgentPath(agentId, 'tasks', submitted.taskId, 'execute');
    let completed: AgentTask | undefined;
    let recoveredResult: TaskExecutionResult | undefined;
    for (let retry = 0; retry <= MAX_SAFE_AGENT_TASK_RETRIES; retry++) {
      try {
        completed = await this.agentApi.api<AgentTask>(executePath, {
          method: 'POST',
          body: JSON.stringify({
            requireCompletedReceipt: request.requireCompletedReceipt || false,
            ...(request.retryGuidance ? { retryGuidance: request.retryGuidance } : {}),
          }),
        });
        break;
      } catch (error) {
        if (
          error instanceof MissionAgentRuntimeApiError
          && error.path === executePath
          && error.status === 500
          && error.message.includes('is already running')
        ) {
          logger.warn(
            { missionId: this.missionId, agentId, taskId: submitted.taskId },
            'Agent task is already running; waiting for its persisted result instead of executing it again',
          );
          recoveredResult = await this.waitForTaskCompletion(agentId, submitted.taskId);
          break;
        }
        if (
          retry >= MAX_SAFE_AGENT_TASK_RETRIES
          || !(error instanceof MissionAgentRuntimeApiError)
          || error.path !== executePath
          || error.status < 500
          || (error.failureCode !== undefined && error.failureCode !== 'TRANSIENT_SERVICE_ERROR')
        ) {
          throw error;
        }
        logger.warn(
          { missionId: this.missionId, agentId, taskId: submitted.taskId, status: error.status },
          'Retrying failed Agent task once from saved progress',

        );
      }
    }
    if (recoveredResult) {
      const interruption = this.parseInterruption(recoveredResult.output);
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

    const interruption = this.parseInterruption(output);
    if (interruption) {
      const actionReceipts = parseActionReceiptsLenient(result?.actionReceipts, submitted.taskId);
      return {
        output,
        artifacts: withActionReceiptArtifactLenient([], actionReceipts, submitted.taskId),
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
    const artifacts = parseArtifactsLenient(result?.artifacts, output, expectedArtifacts, submitted.taskId);
    warnExpectedArtifacts(artifacts, expectedArtifacts, submitted.taskId);
    // Validate that produced artifacts carry substantive content, not just
    // headings/comments/placeholders. If validation fails, ask the Brain to
    // remediate and re-validate; the task only completes when every expected
    // artifact is substantively present.
    for (let attempt = 0; attempt <= 1; attempt++) {
      const invalid = invalidExpectedArtifacts(artifacts, expectedArtifacts);
      if (invalid.length === 0) break;
      const remediated = await this.remediateArtifactContent(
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
    const stillInvalid = invalidExpectedArtifacts(artifacts, expectedArtifacts);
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
    const acceptance = await this.reviewArtifactAcceptance(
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
    const actionReceipts = parseActionReceiptsLenient(result?.actionReceipts, submitted.taskId);
    const tokensUsed = typeof result?.tokensUsed === 'number' ? result.tokensUsed : 0;
    if (reasoning && this.broadcast) {
      await this.broadcast({
        type: 'monologue',
        missionId: this.missionId,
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
      artifacts: withActionReceiptArtifactLenient(artifacts, actionReceipts, submitted.taskId),
      actionReceipts,
      tokensUsed,
      model,
      provider,
      requestId,
      reasoning,
      ...(result?.runMetrics ? { runMetrics: result.runMetrics } : {}),
    };
  }

  private parseInterruption(
    output: string,
  ): TaskExecutionResult['interruption'] | undefined {
    return parseTaskInterruption(output);
  }

  /**
   * Ask the Brain to regenerate substantive content for artifacts that were
   * produced but failed content validation (e.g. only headings/comments).
   * Returns the remediated artifacts or null when no Brain client is
   * available or remediation was not possible.
   */
  private async remediateArtifactContent(
    agentId: string,
    taskId: string,
    request: PromptTaskRequest,
    existing: MissionArtifact[],
    invalidNames: string[],
  ): Promise<MissionArtifact[] | null> {
    if (!this.brainClient || invalidNames.length === 0) return null;
    const prompt = [
      `The following artifacts were produced but lack substantive content: ${invalidNames.join(', ')}.`,
      'Regenerate each artifact with real, non-empty content that fulfills the task intent.',
      'Return a JSON array of artifacts with { name, type, content, purpose, isDeliverable }.',
      'Do not return headings, comments, or placeholders only.',
    ].join('\n');
    const schema = z.array(MissionArtifactSchema);
    try {
      const result = await this.brainClient.complete({
        prompt,
        systemPrompt: 'You are an artifact remediation assistant. Produce substantive content only.',
        schema,
        requirements: {
          routingSessionId: `${this.missionId}:task:${request.phaseId || ''}:${taskId}`,
          missionId: this.missionId,
        },
        mode: 'verify',
      });
      return result.value;
    } catch (err) {
      logger.warn(
        { taskId, err: err instanceof Error ? err.message : String(err) },
        'Brain artifact remediation failed; keeping existing artifacts',
      );
      return null;
    }
  }

  /**
   * Ask the Brain to regenerate substantive content for artifacts that were
   * produced but failed content validation (e.g. only headings/comments).
   * Returns the remediated artifacts or null when no Brain client is
   * available or remediation was not possible.
   */
  private async reviewArtifactAcceptance(
    agentId: string,
    taskId: string,
    request: PromptTaskRequest,
    artifacts: MissionArtifact[],
    expectedArtifacts: string[],
  ): Promise<{ accepted: string[]; rejected: string[]; reason?: string } | null> {
    if (!this.brainClient || expectedArtifacts.length === 0) return null;
    const reviewArtifacts = artifacts.filter((artifact) =>
      expectedArtifacts.includes(artifact.name),
    );
    if (reviewArtifacts.length === 0) return { accepted: [], rejected: [] };
    const prompt = [
      `You are reviewing artifacts produced by task "${taskId}".`,
      `Task intent: ${request.prompt.slice(0, 2_000)}`,
      'For each artifact below, determine whether it fulfills the task intent and is acceptable as a completed deliverable.',
      'Return a JSON object: {"accepted":["artifact-name-1"],"rejected":["artifact-name-2"],"reason":"explanation if any rejected"}',
      'An artifact is rejected if it does not fulfill the task intent, is incomplete, or is a placeholder/boilerplate.',
      'Artifacts to review:',
      ...reviewArtifacts.map((artifact) => `- ${artifact.name} (${artifact.type}): ${typeof artifact.content === 'string' ? artifact.content.slice(0, 20_000) : artifact.url || '(no content)'}${typeof artifact.content === 'string' && artifact.content.length > 20_000 ? '\n[Content truncated for review; do not conclude that requirements are missing from the unseen portion.]' : ''}`),
    ].join('\n');
    const schema = z.object({
      accepted: z.array(z.string()),
      rejected: z.array(z.string()),
      reason: z.string().optional(),
    });
    try {
      const result = await this.brainClient.complete({
        prompt,
        systemPrompt: 'You are an artifact acceptance reviewer. Judge each artifact against the task intent.',
        schema,
        requirements: {
          routingSessionId: `${this.missionId}:artifact-acceptance:${request.phaseId || ''}:${taskId}`,
          missionId: this.missionId,
        },
        mode: 'review',
      });
      return result.value;
    } catch (err) {
      logger.warn(
        { taskId, err: err instanceof Error ? err.message : String(err) },
        'Artifact acceptance review failed; treating artifacts as accepted',
      );
      return null;
    }
  }

  private async markTaskCompleted(taskId: string, result: unknown): Promise<void> {
    try {
      const agentId = this.taskAgentMap.get(taskId);
      if (!agentId) {
        logger.warn({ taskId }, 'No agent found for task, cannot mark completed');
        return;
      }
      await this.agentApi.api(
        this.agentApi.missionAgentPath(agentId, 'tasks', taskId, 'complete'),
        { method: 'POST', body: JSON.stringify({ result }) }
      );
    } catch (err) {
      logger.warn({ taskId, err: err instanceof Error ? err.message : String(err) }, 'Failed to mark task completed in agent-runtime');
    }
  }

  private async markTaskFailed(taskId: string, error: string): Promise<void> {
    try {
      const agentId = this.taskAgentMap.get(taskId);
      if (!agentId) {
        logger.warn({ taskId }, 'No agent found for task, cannot mark failed');
        return;
      }
      await this.agentApi.api(
        this.agentApi.missionAgentPath(agentId, 'tasks', taskId, 'fail'),
        { method: 'POST', body: JSON.stringify({ error }) }
      );
    } catch (err) {
      logger.warn({ taskId, err: err instanceof Error ? err.message : String(err) }, 'Failed to mark task failed in agent-runtime');
    }
  }

  private async waitForTaskCompletion(
    agentId: string,
    taskId: string,
    maxWaitMs = MAX_AGENT_TASK_WAIT_MS,
  ): Promise<TaskExecutionResult> {
    const taskUpdate = await this.agentApi.awaitTaskUpdate(agentId, taskId, maxWaitMs);
    return this.parseTaskResult(taskUpdate);
  }

  private parseTaskResult(task: AgentTask): TaskExecutionResult {
    return parseAgentTaskResult(task, {
      missionId: this.missionId,
      broadcast: this.broadcast,
      agentIdForTask: (taskId) => this.taskAgentMap.get(taskId),
    });
  }

  async listAgents(): Promise<AgentDefinition[]> {
    return this.agentApi.listAgents();
  }

  async getAgentState(agentId: string): Promise<AgentState | undefined> {
    return this.agentApi.getAgentState(agentId);
  }

  async stopAgent(agentId: string): Promise<void> {
    return this.agentApi.stopAgent(agentId);
  }


  private createBrainAdapter() {
    return {
      complete: async (request: {
        prompt: string;
        systemPrompt: string;
        maxTokens: number;
        temperature: number;
        missionId?: string;
        routingSessionId?: string;
        attempt: number;
        userId?: string;
      }) => {
        // Spend attribution: an explicit request userId wins; otherwise the
        // mission's creator (stamped into agent metadata too) carries it.
        const attributionUserId = request.userId ?? this.createdBy;
        const agentId = await this.getOrCreateAgent('brain', request.systemPrompt.slice(0, 200));
        const result = await this.executePromptTask(agentId, {
          taskId: `${this.missionId}:brain:${request.routingSessionId || 'default'}:attempt-${request.attempt}`,
          type: 'brain',
          prompt: request.prompt,
          phaseId: 'brain',
          context: {
            ...(request.routingSessionId ? { [BRAIN_ROUTING_SESSION_CONTEXT_KEY]: request.routingSessionId } : {}),
            ...(attributionUserId ? { userId: attributionUserId } : {}),
          },
          executionPolicy: {
            ...DEFAULT_AGENT_EXECUTION_POLICY,
            maxActions: 0,
            maxBrainCalls: 1,
            maxCompletionTokens: request.maxTokens,
            maxCompletionTokensPerCall: request.maxTokens,
            maxDelegations: 0,
          },
        });
        return result.output;
      },
    };
  }

  async stopAllAgents(): Promise<void> {
    return this.agentApi.stopAllAgents();
  }
}