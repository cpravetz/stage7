export { ToolExecutor } from './ToolExecutor';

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
  type WorkspaceExecutionOpts,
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
  type BuildRuntimeWorkflowParams,
  type WorkflowRuntimeDeps,
} from './tool-executor-workflow';

export {
  nestedExecutorCallback,
  resolveNestedTool,
  currentExecutionApproved,
  currentExecutionAssistantId,
  nestedExecutionDepth,
  MAX_NESTING_DEPTH,
  type NestedExecutorCallback,
} from './tool-executor-nested';

export { execute, executeOrRequestCredentials, runtimeFor } from './tool-executor-core';
export type { ToolExecutorState } from './tool-executor-state';
export type { PendingCredentialRequest, ExistingExecutionResolution } from './tool-executor-types';
