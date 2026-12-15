import { logger } from '@stage7/shared';
import {
  AgentDefinition,
  AgentTask,
  AgentState,
  AgentToolPolicy,
  DEFAULT_AGENT_EXECUTION_POLICY,
  BRAIN_ROUTING_SESSION_CONTEXT_KEY,
  isAgentConversationPayload,
} from '@stage7/shared';
import { Plan, Phase, Task, MissionArtifact, AgentExecutionPolicy } from '@stage7/shared';
import { BrainClient } from '../../brain/BrainClient';
import { AgentApi } from '../AgentApi';
import { applyRuntimeTaskRequirements } from '../TaskRequirements';
import { buildTaskPrompt } from '../TaskPromptBuilder';
import {
  invalidExpectedArtifacts,
  parseActionReceiptsLenient,
  parseArtifactsLenient,
  warnExpectedArtifacts,
  withActionReceiptArtifactLenient,
} from '../TaskResultParser';
import { missionExecutionEvidenceGaps } from '../../types/workflow';
import type { CompletedTaskSummary, MissionPendingInteraction } from '../../types/workflow';
import type { PlannerProgressReporter } from '../../planner/MissionPlanner';
import { MAX_AGENT_TASK_WAIT_MS, MAX_SAFE_AGENT_TASK_RETRIES } from './agentTypes';
import type {
  MissionAgentConfig,
  MissionAgentToolGrant,
  MissionPhaseReview,
  PromptTaskRequest,
  TaskExecutionResult,
} from './agentTypes';
import { parseMissionAgentToolPolicies, resolveToolAccess, assertToolAccess } from './toolPolicyManager';
import {
  emitMonologue,
  reportBrainComplaint,
  type EmitMonologueParams,
} from './monologueEmitter';
import {
  registerPlannerAgent,
  evaluatePlanLoad,
  getOrCreateAgent,
  getAgentIdForRole,
} from './agentManager';
import { generatePlan } from './generatePlan';
import { selectNextTask } from './taskSelection';
import { reviewPhase } from './phaseReview';
import { reviewMissionCompletion } from './completionReview';
import {
  executeTask,
  executePromptTask,
  parseInterruption,
  waitForTaskCompletion,
  parseTaskResult,
} from './taskExecutor';
import { remediateArtifactContent, reviewArtifactAcceptance } from './artifactHandling';
import { markTaskCompleted, markTaskFailed } from './taskLifecycle';
import { listAgents, getAgentState, stopAgent, stopAllAgents } from './agentLifecycle';
import { createBrainAdapter } from './brainAdapter';

interface MissionAgentRuntimeContext {
  missionId: string;
  tenantId: string;
  broadcast?: (event: { type: string; missionId: string; timestamp: number; data?: any }) => Promise<void>;
  agentToolPolicies: Map<string, MissionAgentToolGrant>;
  entityId?: string;
  assistantId?: string;
  createdBy?: string;
  missionRetryCount: number;
  agentApi: AgentApi;
  brainClient?: BrainClient;
  agentCache: Map<string, string>;
  taskAgentMap?: Map<string, string>;
  logger?: any;
  getOrCreateAgent: (agentRole: string, systemPrompt: string) => Promise<string>;
  registerPlannerAgent: (systemPrompt: string) => Promise<string>;
  getAgentIdForRole: (agentRole: string) => string;
  emitMonologue: (params: EmitMonologueParams) => Promise<void>;
  reportBrainComplaint: (requestId: string | undefined, reason: string) => Promise<void>;
  executePromptTask?: (agentId: string, request: PromptTaskRequest) => Promise<TaskExecutionResult>;
  parseInterruption?: (output: string) => TaskExecutionResult['interruption'] | undefined;
  waitForTaskCompletion?: (agentId: string, taskId: string, maxWaitMs?: number) => Promise<TaskExecutionResult>;
  parseTaskResult?: (task: AgentTask) => TaskExecutionResult;
  remediateArtifactContent?: (agentId: string, taskId: string, request: PromptTaskRequest, existing: MissionArtifact[], invalidNames: string[]) => Promise<MissionArtifact[] | null>;
  reviewArtifactAcceptance?: (agentId: string, taskId: string, request: PromptTaskRequest, artifacts: MissionArtifact[], expectedArtifacts: string[]) => Promise<{ accepted: string[]; rejected: string[]; reason?: string } | null>;
  resolveToolAccess?: (agentRole: string) => { tools: string[]; policy?: AgentToolPolicy };
  assertToolAccess?: (agent: AgentDefinition, role: string) => void;
  applyRuntimeTaskRequirements?: typeof applyRuntimeTaskRequirements;
  buildTaskPrompt?: typeof buildTaskPrompt;
  missionExecutionEvidenceGaps?: typeof missionExecutionEvidenceGaps;
  isAgentConversationPayload?: typeof isAgentConversationPayload;
  invalidExpectedArtifacts?: typeof invalidExpectedArtifacts;
  parseArtifactsLenient?: typeof parseArtifactsLenient;
  parseActionReceiptsLenient?: typeof parseActionReceiptsLenient;
  withActionReceiptArtifactLenient?: typeof withActionReceiptArtifactLenient;
  warnExpectedArtifacts?: typeof warnExpectedArtifacts;
  MAX_SAFE_AGENT_TASK_RETRIES?: number;
  MAX_AGENT_TASK_WAIT_MS?: number;
  agentIdForTask?: (taskId: string) => string | undefined;
}

function missionRetryCountFromConfig(config: MissionAgentConfig): number {
  const retryCount = config.metadata?.retryCount;
  if (
    retryCount !== undefined
    && (typeof retryCount !== 'number' || !Number.isSafeInteger(retryCount) || retryCount < 0)
  ) {
    throw new Error('metadata.retryCount must be a non-negative safe integer');
  }
  return typeof retryCount === 'number' ? retryCount : 0;
}

export class MissionAgentRuntimeFacade {
  private missionId: string;
  private tenantId: string;
  private broadcast: NonNullable<MissionAgentConfig['broadcast']>;
  private agentToolPolicies: Map<string, MissionAgentToolGrant>;
  private entityId?: string;
  private assistantId?: string;
  private createdBy?: string;
  private missionRetryCount: number;
  private agentApi: AgentApi;
  private brainClient: BrainClient;
  private agentCache: Map<string, string>;
  private taskAgentMap: Map<string, string>;
  private runtimeContext: MissionAgentRuntimeContext;

  constructor(config: MissionAgentConfig) {
    this.initFields(config);
    this.initBrainClient();
    this.runtimeContext = this.buildRuntimeContext();
  }

  private initFields(config: MissionAgentConfig): void {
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
    this.missionRetryCount = missionRetryCountFromConfig(config);
    this.agentCache = new Map();
    this.taskAgentMap = new Map();
  }

  private initBrainClient(): void {
    const self = this;
    const brainAdapter = createBrainAdapter({
      missionId: self.missionId,
      createdBy: self.createdBy,
      getOrCreateAgent: (agentRole: string, systemPrompt: string) => self.getOrCreateAgent(agentRole, systemPrompt),
      executePromptTask: (agentId: string, task: any) => self.executePromptTask(agentId, task),
      DEFAULT_AGENT_EXECUTION_POLICY,
      BRAIN_ROUTING_SESSION_CONTEXT_KEY,
    });
    this.brainClient = new BrainClient(brainAdapter);
  }

  private buildRuntimeContext(): MissionAgentRuntimeContext {
    const self = this;
    return {
      missionId: this.missionId,
      tenantId: this.tenantId,
      broadcast: this.broadcast,
      agentToolPolicies: this.agentToolPolicies,
      entityId: this.entityId,
      assistantId: this.assistantId,
      createdBy: this.createdBy,
      missionRetryCount: this.missionRetryCount,
      agentApi: this.agentApi,
      brainClient: this.brainClient,
      agentCache: this.agentCache,
      taskAgentMap: this.taskAgentMap,
      logger,
      getOrCreateAgent: (agentRole: string, systemPrompt: string) => self.getOrCreateAgent(agentRole, systemPrompt),
      registerPlannerAgent: (systemPrompt: string) => self.registerPlannerAgent(systemPrompt),
      getAgentIdForRole: (agentRole: string) => self.getAgentIdForRole(agentRole),
      emitMonologue: (params: EmitMonologueParams) => self.emitMonologue(params),
      reportBrainComplaint: (requestId: string | undefined, reason: string) => self.reportBrainComplaint(requestId, reason),
      executePromptTask: (agentId: string, request: PromptTaskRequest) => self.executePromptTask(agentId, request),
      parseInterruption: (output: string) => self.parseInterruption(output),
      waitForTaskCompletion: (agentId: string, taskId: string, maxWaitMs?: number) => self.waitForTaskCompletion(agentId, taskId, maxWaitMs),
      parseTaskResult: (task: AgentTask) => self.parseTaskResult(task),
      remediateArtifactContent: (agentId: string, taskId: string, request: PromptTaskRequest, existing: MissionArtifact[], invalidNames: string[]) => self.remediateArtifactContent(agentId, taskId, request, existing, invalidNames),
      reviewArtifactAcceptance: (agentId: string, taskId: string, request: PromptTaskRequest, artifacts: MissionArtifact[], expectedArtifacts: string[]) => self.reviewArtifactAcceptance(agentId, taskId, request, artifacts, expectedArtifacts),
      resolveToolAccess: (agentRole: string) => self.resolveToolAccess(agentRole),
      assertToolAccess: (agent: AgentDefinition, role: string) => self.assertToolAccess(agent, role),
      applyRuntimeTaskRequirements,
      buildTaskPrompt,
      missionExecutionEvidenceGaps,
      isAgentConversationPayload,
      invalidExpectedArtifacts,
      parseArtifactsLenient,
      parseActionReceiptsLenient,
      withActionReceiptArtifactLenient,
      warnExpectedArtifacts,
      MAX_SAFE_AGENT_TASK_RETRIES,
      MAX_AGENT_TASK_WAIT_MS,
      agentIdForTask: (taskId: string) => this.taskAgentMap.get(taskId),
    };
  }

  async emitMonologue(params: EmitMonologueParams): Promise<void> {
    return emitMonologue(params, this.runtimeContext);
  }

  async reportBrainComplaint(requestId: string | undefined, reason: string): Promise<void> {
    return reportBrainComplaint(requestId, reason, this.runtimeContext);
  }

  async registerPlannerAgent(systemPrompt: string): Promise<string> {
    return registerPlannerAgent(systemPrompt, this.runtimeContext);
  }

  async evaluatePlanLoad(params: {
    missionId: string;
    prompt: string;
    context?: Record<string, unknown>;
    existingPlan?: Plan | null;
    isRetry?: boolean;
    isResume?: boolean;
    checkpointPlan?: Plan | null;
  }): Promise<{ loadExisting: boolean; plan?: Plan; reason: string; taskId?: string; response?: string; disposition: 'load_existing' | 'regenerate_plan' | 'retry_task' | 'direct_response' }> {
    return evaluatePlanLoad(params, this.runtimeContext);
  }

  async generatePlan(prompt: string, context?: Record<string, unknown>, onProgress?: PlannerProgressReporter): Promise<Plan> {
    return generatePlan(prompt, context, onProgress, this.runtimeContext);
  }

  async selectNextTask(
    missionGoal: string,
    plan: Plan,
    phase: Phase,
    completedTaskIds: string[],
    completedTaskSummaries: CompletedTaskSummary[] = [],
  ): Promise<Task> {
    return selectNextTask(missionGoal, plan, phase, completedTaskIds, completedTaskSummaries, this.runtimeContext);
  }

  async reviewPhase(
    missionGoal: string,
    plan: Plan,
    phase: Phase,
    completedTaskSummaries: CompletedTaskSummary[],
    reviewIndex: number,
  ): Promise<MissionPhaseReview> {
    return reviewPhase(missionGoal, plan, phase, completedTaskSummaries, reviewIndex, this.runtimeContext);
  }

  async reviewMissionCompletion(
    missionGoal: string,
    planSummary: string,
    completedTaskSummaries: CompletedTaskSummary[],
  ): Promise<{ satisfied: boolean; gaps: string[]; verificationFailed?: boolean }> {
    return reviewMissionCompletion(missionGoal, planSummary, completedTaskSummaries, this.runtimeContext);
  }

  async getOrCreateAgent(agentRole: string, systemPrompt: string): Promise<string> {
    return getOrCreateAgent(agentRole, systemPrompt, this.runtimeContext);
  }

  getAgentIdForRole(agentRole: string): string {
    return getAgentIdForRole(agentRole, this.agentCache, this.missionId);
  }

  resolveToolAccess(agentRole: string): { tools: string[]; policy?: AgentToolPolicy } {
    return resolveToolAccess(agentRole, this.agentToolPolicies);
  }

  assertToolAccess(agent: AgentDefinition, role: string): void {
    assertToolAccess(agent, role, this.agentToolPolicies);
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
    return executeTask(agentId, task, phase, plan, requireCompletedReceipt, executionPolicy, completedTaskSummaries, retryGuidance, continuation, missionGoal, userMessages, this.runtimeContext);
  }

  async executePromptTask(agentId: string, request: PromptTaskRequest): Promise<TaskExecutionResult> {
    return executePromptTask(agentId, request, this.runtimeContext);
  }

  parseInterruption(output: string): TaskExecutionResult['interruption'] | undefined {
    return parseInterruption(output);
  }

  async waitForTaskCompletion(
    agentId: string,
    taskId: string,
    maxWaitMs: number = MAX_AGENT_TASK_WAIT_MS,
  ): Promise<TaskExecutionResult> {
    return waitForTaskCompletion(agentId, taskId, maxWaitMs, this.runtimeContext);
  }

  parseTaskResult(task: AgentTask): TaskExecutionResult {
    return parseTaskResult(task, {
      missionId: this.missionId,
      broadcast: this.broadcast,
      agentIdForTask: (taskId: string) => this.taskAgentMap.get(taskId),
    });
  }

  async remediateArtifactContent(
    agentId: string,
    taskId: string,
    request: PromptTaskRequest,
    existing: MissionArtifact[],
    invalidNames: string[],
  ): Promise<MissionArtifact[] | null> {
    return remediateArtifactContent(agentId, taskId, request, existing, invalidNames, {
      missionId: this.missionId,
      brainClient: this.brainClient ?? null,
      logger,
    });
  }

  async reviewArtifactAcceptance(
    agentId: string,
    taskId: string,
    request: PromptTaskRequest,
    artifacts: MissionArtifact[],
    expectedArtifacts: string[],
  ): Promise<{ accepted: string[]; rejected: string[]; reason?: string } | null> {
    return reviewArtifactAcceptance(agentId, taskId, request, artifacts, expectedArtifacts, {
      missionId: this.missionId,
      brainClient: this.brainClient ?? null,
      logger,
    });
  }

  async markTaskCompleted(taskId: string, result: unknown): Promise<void> {
    return markTaskCompleted(taskId, result, { taskAgentMap: this.taskAgentMap, agentApi: this.agentApi, logger });
  }

  async markTaskFailed(taskId: string, error: string): Promise<void> {
    return markTaskFailed(taskId, error, { taskAgentMap: this.taskAgentMap, agentApi: this.agentApi, logger });
  }

  async listAgents(): Promise<AgentDefinition[]> {
    return listAgents({ agentApi: this.agentApi });
  }

  async getAgentState(agentId: string): Promise<AgentState | undefined> {
    return getAgentState(agentId, { agentApi: this.agentApi });
  }

  async stopAgent(agentId: string): Promise<void> {
    return stopAgent(agentId, { agentApi: this.agentApi });
  }

  async stopAllAgents(): Promise<void> {
    return stopAllAgents({ agentApi: this.agentApi });
  }
}
