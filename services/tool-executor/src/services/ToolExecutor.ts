import { createInMemoryEventLog, type EventLog } from './EventLog';
import { createExecutionRecordStore, type ExecutionRecordStore } from './ExecutionRecordStore';
import { pendingApprovalStore, type PendingApprovalStore } from './PendingApprovalStore';
import { AssistantWorkspaceManager } from './AssistantWorkspaceManager';
import { ToolConfigResolver } from './ToolConfig';
import { ToolDispatcher } from './ToolDispatcher';
import { ToolEventDispatcher } from './ToolEventDispatcher';
import { createCapabilityBudgetStore, type CapabilityBudgetStore } from './CapabilityBudgetStore';
import {
  clarificationCheckpointStore,
  type ClarificationCheckpointStore,
  type ClarificationCheckpoint,
} from './ClarificationCheckpointStore';
import { MCPClient, MCPHTTPClient, MCPServerConfig } from './MCPClient';
import type { EventOrigin } from '../adk/events';
import type { AssistantWorkflow } from '../adk/workflow-common';
import type {
  Tool,
  ToolExecution,
  WorkflowState,
  CredentialRequest,
  CredentialRequiredError,
  ApprovalSummary,
  HandoffRequest,
  RuntimeWorkflow,
  ExecutionRecord,
} from '../types';
import type { ToolExecutorConfig } from './tool-executor-config';
import type { ToolExecutorState } from './tool-executor-state';
import type { PendingCredentialRequest } from './tool-executor-types';
import { execute as coreExecute, executeOrRequestCredentials as coreExecuteOrRequestCredentials } from './tool-executor-core';
import {
  getCredentialRequest as getCredentialRequestImpl,
  submitCredentials as submitCredentialsImpl,
  retryExecution as retryExecutionImpl,
  resumeClarification as resumeClarificationImpl,
  listClarificationCheckpoints as listClarificationCheckpointsImpl,
} from './tool-executor-credentials';
import {
  registerMCPServer as registerMCPServerImpl,
  registerMCPServerWithCredentials as registerMCPServerWithCredentialsImpl,
  unregisterMCPServer as unregisterMCPServerImpl,
} from './tool-executor-mcp';
import {
  findDownstreamEventTriggers as findDownstreamEventTriggersImpl,
  dispatchEventTrigger as dispatchEventTriggerImpl,
} from './tool-executor-events';
import {
  enforceConfirmation as enforceConfirmationImpl,
  generateApprovalSummary as generateApprovalSummaryImpl,
  previewAction as previewActionImpl,
} from './tool-executor-approvals';
import {
  requestHandoff as requestHandoffImpl,
  acceptHandoff as acceptHandoffImpl,
  rejectHandoff as rejectHandoffImpl,
  getHandoffRequest as getHandoffRequestImpl,
  getHandoffRequests as getHandoffRequestsImpl,
} from './tool-executor-handoffs';
import {
  buildRuntimeWorkflow as buildRuntimeWorkflowImpl,
  getExecutionStates as getExecutionStatesImpl,
  clearExecutionState as clearExecutionStateImpl,
} from './tool-executor-workflow';
import { getExecutionRecord as getExecutionRecordImpl } from './tool-executor-records';
import { nestedExecutorCallback } from './tool-executor-nested';

export class ToolExecutor {
  private mcpClients = new Map<string, MCPClient | MCPHTTPClient>();
  private mcpServerConfigs = new Map<string, MCPServerConfig>();
  private pendingCredentialRequests = new Map<string, PendingCredentialRequest>();
  private pendingCredentialOverrides = new Map<string, Record<string, string>>();
  private nestedExecutionDepth = 0;
  private currentExecutionApproved = false;
  private currentExecutionAssistantId: string | undefined = undefined;
  private handlerReachedExecutions = new Set<string>();
  private readonly capabilityBudgets: CapabilityBudgetStore = createCapabilityBudgetStore();
  private readonly clarificationCheckpoints: ClarificationCheckpointStore = clarificationCheckpointStore;
  private activeContextObject: string | null = null;
  private executionStates = new Map<string, WorkflowState>();
  private toolRegistry: Map<string, Tool> | null = null;
  private handoffRequests = new Map<string, HandoffRequest>();
  private executionContexts = new Map<string, { workspaceId?: string; assistantId?: string; context?: Record<string, unknown> }>();
  private workspaceManager: AssistantWorkspaceManager | null = null;
  private readonly config: ToolConfigResolver;
  private readonly dispatcher: ToolDispatcher;
  private readonly events: ToolEventDispatcher;
  private readonly executionRecordStore: ExecutionRecordStore;
  private readonly eventLog: EventLog;
  readonly pendingApprovals: PendingApprovalStore;

  private get state(): ToolExecutorConfig & ToolExecutorState {
    return this as unknown as ToolExecutorConfig & ToolExecutorState;
  }

  constructor(
    toolRegistry?: Map<string, Tool>,
    workspaceManager?: AssistantWorkspaceManager,
    eventLog: EventLog = createInMemoryEventLog(),
    executionRecordStore: ExecutionRecordStore = createExecutionRecordStore(),
    pendingApprovals: PendingApprovalStore = pendingApprovalStore,
  ) {
    this.toolRegistry = toolRegistry || null;
    this.workspaceManager = workspaceManager || null;
    this.executionRecordStore = executionRecordStore;
    this.eventLog = eventLog;
    this.pendingApprovals = pendingApprovals;
    this.config = new ToolConfigResolver(this.pendingCredentialOverrides);
    const nestedExecutor = nestedExecutorCallback(this.state);
    this.dispatcher = new ToolDispatcher(this.toolRegistry, this.mcpClients, this.config, nestedExecutor);
    this.events = new ToolEventDispatcher(this.toolRegistry, eventLog, nestedExecutor);
  }

  findDownstreamEventTriggers(eventId: string, emitterId?: string): Tool[] {
    return findDownstreamEventTriggersImpl(this.state, eventId, emitterId);
  }

  dispatchEventTrigger(
    tool: Tool,
    upstreamData: unknown,
    workspaceId?: string,
    loop?: EventOrigin,
    userId?: string,
    eventId?: string,
  ): Promise<void> {
    return dispatchEventTriggerImpl(this.state, tool, upstreamData, workspaceId, loop, userId, eventId);
  }

  async execute(
    tool: Tool,
    input: Record<string, unknown>,
    opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown>; executionId?: string; idempotencyKey?: string; requestId?: string; [key: string]: unknown },
  ): Promise<ToolExecution> {
    return coreExecute(this.state, this.state, tool, input, opts);
  }

  async executeOrRequestCredentials(
    tool: Tool,
    input: Record<string, unknown>,
    providedCredentials?: Record<string, string>,
    opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown>; executionId?: string; idempotencyKey?: string; requestId?: string; [key: string]: unknown },
  ): Promise<ToolExecution | CredentialRequiredError> {
    return coreExecuteOrRequestCredentials(this.state, this.state, tool, input, providedCredentials, opts);
  }

  async generatePlugin(request: { description: string; requirements?: string[]; context?: Record<string, unknown> }): Promise<{ success: boolean; tool?: Tool; error?: string }> {
    return this.dispatcher.generatePlugin(request);
  }

  async healCodeTool(tool: Tool, input: Record<string, unknown>, errorMessage: string): Promise<{ success: boolean; fixedSourceCode?: string; error?: string }> {
    return this.dispatcher.healCodeTool(tool, input, errorMessage);
  }

  registerMCPServer(config: MCPServerConfig): void {
    registerMCPServerImpl(this.state, config);
  }

  async registerMCPServerWithCredentials(config: MCPServerConfig): Promise<void> {
    await registerMCPServerWithCredentialsImpl(this.state, config);
  }

  unregisterMCPServer(id: string): void {
    unregisterMCPServerImpl(this.state, id);
  }

  async getCredentialRequest(executionId: string): Promise<CredentialRequest | undefined> {
    return getCredentialRequestImpl(this.state, executionId);
  }

  async submitCredentials(
    executionId: string,
    submission: { credentials: Record<string, string>; storeInVault?: boolean; vaultSecretId?: string; idempotencyKey?: string },
  ): Promise<ToolExecution | CredentialRequiredError> {
    return submitCredentialsImpl(this.state, executionId, submission);
  }

  async retryExecution(executionId: string): Promise<ToolExecution | CredentialRequiredError> {
    return retryExecutionImpl(this.state, executionId);
  }

  enforceConfirmation(tool: Tool, input: Record<string, unknown>, executionId: string): void {
    enforceConfirmationImpl(this.state, tool, input, executionId);
  }

  generateApprovalSummary(tool: Tool, input: Record<string, unknown>): ApprovalSummary {
    return generateApprovalSummaryImpl(tool, input);
  }

  previewAction(tool: Tool, input: Record<string, unknown>): ApprovalSummary {
    return previewActionImpl(tool, input);
  }

  requestHandoff(destinationToolId: string, destinationToolName: string, objectContext: string): HandoffRequest {
    return requestHandoffImpl(this.state, destinationToolId, destinationToolName, objectContext);
  }

  acceptHandoff(handoffId: string): boolean {
    return acceptHandoffImpl(this.state, handoffId);
  }

  rejectHandoff(handoffId: string): boolean {
    return rejectHandoffImpl(this.state, handoffId);
  }

  getHandoffRequest(handoffId: string): HandoffRequest | undefined {
    return getHandoffRequestImpl(this.state, handoffId);
  }

  getHandoffRequests(): HandoffRequest[] {
    return getHandoffRequestsImpl(this.state);
  }

  getExecutionStates(): Map<string, WorkflowState> {
    return getExecutionStatesImpl(this.state);
  }

  clearExecutionState(executionId: string): boolean {
    return clearExecutionStateImpl(this.state, executionId);
  }

  buildRuntimeWorkflow(params: {
    executionId: string;
    workflow: AssistantWorkflow;
    workspaceId?: string;
    assistantId?: string;
    context?: Record<string, unknown>;
    lastResultId?: string;
  }): RuntimeWorkflow {
    return buildRuntimeWorkflowImpl(this.state, params);
  }

  async listClarificationCheckpoints(): Promise<ClarificationCheckpoint[]> {
    return listClarificationCheckpointsImpl(this.state);
  }

  async resumeClarification(checkpointExecutionId: string, answer: unknown, answeredBy?: string): Promise<ToolExecution> {
    return resumeClarificationImpl(this.state, checkpointExecutionId, answer, answeredBy);
  }

  async getExecutionRecord(executionId: string): Promise<ExecutionRecord | null> {
    return getExecutionRecordImpl(this.state, executionId);
  }
}

export type { FtpExecutionOptions, FtpExecutionResult } from '../executors/FtpExecutor';
export type { WebhookDispatchOptions, WebhookDispatchResult } from '../executors/WebhookExecutor';
export type { DatabaseQueryOptions, DatabaseQueryResult } from '../executors/DatabaseExecutor';
export type { FileStorageOptions, FileStorageResult } from '../executors/FileStorageExecutor';
export type { ApprovalSummary } from '../types';

export {
  CONTEXT_POLICY,
  CONTEXT_KEYS,
  normalizeNestedPayload,
  extractAwaitingInput,
  awaitingInputFromEnvelope,
} from './tool-executor-helpers';

export {
  normalizeExecutionId,
  requestedExecutionId,
  isTerminalLifecycle,
  capabilityBudgetRefusal,
} from './tool-executor-config';
export type { ToolExecutorConfig } from './tool-executor-config';

export {
  providerCapability,
  reconcileExternalExecution,
  loadExecutionRecord,
  saveExecutionRecord,
  executionFromRecord,
  mergeExecutionReconciliation,
  withDuplicateReconciliation,
  receiptBlocksReattempt,
  getExecutionRecord,
  restorePendingCredentialRequest,
  resolveExistingExecution,
  type ExistingExecutionResolution,
} from './tool-executor-records';

export {
  isCredentialRequiredError,
  submitCredentials,
  retryExecution,
  getCredentialRequest,
  pauseForClarification,
  resumeClarification,
  listClarificationCheckpoints,
} from './tool-executor-credentials';

export {
  ensureWorkspace,
  recordWorkspaceExecution,
  recordWorkspaceApproval,
  findWorkflow,
  assistantOwnerOf,
  normalizeAssistantId,
} from './tool-executor-workspace';

export {
  registerMCPServer,
  registerMCPServerWithCredentials,
  unregisterMCPServer,
} from './tool-executor-mcp';

export {
  enforceConfirmation,
  generateApprovalSummary,
  previewAction,
  countAffectedRecords,
  inferSideEffects,
  enqueueApproval,
} from './tool-executor-approvals';

export {
  findDownstreamEventTriggers,
  dispatchEventTrigger,
  dispatchOutcomeEvent,
  loopOf,
  liftUserMarker,
  stripLoopMarker,
  contextUserId,
} from './tool-executor-events';

export {
  requestHandoff,
  acceptHandoff,
  rejectHandoff,
  getHandoffRequest,
  getHandoffRequests,
  extractContext,
  validateSameContext,
} from './tool-executor-handoffs';

export {
  buildRuntimeWorkflow,
  deriveNextActions,
  deriveNextStep,
  stateTransitions,
  setWorkflowState,
  getWorkflowState,
  transitionTo,
  getExecutionStates,
  clearExecutionState,
} from './tool-executor-workflow';

export {
  nestedExecutorCallback,
  resolveNestedTool,
  currentExecutionApproved,
  currentExecutionAssistantId,
  nestedExecutionDepth,
  MAX_NESTING_DEPTH,
} from './tool-executor-nested';

export { execute, executeOrRequestCredentials, runtimeFor } from './tool-executor-core';
export type { ToolExecutorState } from './tool-executor-state';
export type { PendingCredentialRequest } from './tool-executor-types';
