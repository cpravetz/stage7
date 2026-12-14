import { MCPClient, MCPHTTPClient, MCPServerConfig } from './MCPClient';
import type { Tool, WorkflowState, CredentialRequest, HandoffRequest } from '../types';
import { AssistantWorkspaceManager } from './AssistantWorkspaceManager';
import { ToolConfigResolver } from './ToolConfig';
import { ToolDispatcher } from './ToolDispatcher';
import { ToolEventDispatcher } from './ToolEventDispatcher';
import type { ExecutionRecordStore } from './ExecutionRecordStore';
import type { PendingApprovalStore } from './PendingApprovalStore';
import { CapabilityBudgetStore } from './CapabilityBudgetStore';
import { ClarificationCheckpointStore } from './ClarificationCheckpointStore';
import type { EventLog } from './EventLog';
import type { PendingCredentialRequest } from './tool-executor-types';

export interface ToolExecutorState {
  mcpClients: Map<string, MCPClient | MCPHTTPClient>;
  mcpServerConfigs: Map<string, MCPServerConfig>;
  pendingCredentialRequests: Map<string, PendingCredentialRequest>;
  pendingCredentialOverrides: Map<string, Record<string, string>>;
  nestedExecutionDepth: number;
  currentExecutionApproved: boolean;
  currentExecutionAssistantId: string | undefined;
  handlerReachedExecutions: Set<string>;
  capabilityBudgets: CapabilityBudgetStore;
  clarificationCheckpoints: ClarificationCheckpointStore;
  activeContextObject: string | null;
  executionStates: Map<string, WorkflowState>;
  executionContexts: Map<string, { workspaceId?: string; assistantId?: string; context?: Record<string, unknown> }>;
  handoffRequests: Map<string, HandoffRequest>;
  workspaceManager: AssistantWorkspaceManager | null;
  toolRegistry: Map<string, Tool> | null;
  config: ToolConfigResolver;
  dispatcher: ToolDispatcher;
  events: ToolEventDispatcher;
  executionRecordStore: ExecutionRecordStore;
  pendingApprovals: PendingApprovalStore;
  eventLog: EventLog;
}
