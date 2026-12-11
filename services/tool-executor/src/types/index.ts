import { Stage7Error } from '@stage7/shared';
import type { ClassifiedError } from '../utils/ErrorHandler';

/**
 * Schema property definition with full UI metadata support.
 * Extends JSON Schema with fields needed by the skill panel UI.
 */
export type SchemaPropertyType = string | string[];

export type SchemaPropertyValue =
  | SchemaProperty
  | SchemaRecord
  | string
  | number
  | boolean
  | null
  | readonly SchemaPropertyValue[];

export interface SchemaProperty {
  type?: SchemaPropertyType;
  title?: string;
  label?: string;
  'x-label'?: string;
  description?: string;
  hint?: string;
  default?: unknown;
  examples?: unknown[];
  format?: string;
  multiline?: boolean;
  sensitive?: boolean;
  order?: number;
  group?: string;
  required?: boolean;
  enum?: readonly unknown[];
  items?: SchemaPropertyValue | readonly SchemaPropertyValue[];
  properties?: Record<string, SchemaPropertyValue>;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  [key: string]: unknown;
}

export type SchemaRecord = Record<string, unknown> & {
  type?: SchemaPropertyType;
  properties?: Record<string, SchemaPropertyValue>;
  required?: readonly string[];
  additionalProperties?: boolean | SchemaPropertyValue;
  [key: string]: unknown;
};

/**
 * How a Skill can be invoked (ADK_DEVELOPER_GUIDE.md §8).
 *
 * `cron`/`defaultInput` and `eventSource`/`mapEventToInput` are the documented
 * field names. `cadence` and `on` are the older spellings the shipped triggers
 * already use; both are accepted so a blueprint can migrate a trigger at a time,
 * and the scheduler prefers the documented name when both are present.
 */
export type SkillTrigger =
  | { kind: 'user'; phrase_examples: string[] }
  | { kind: 'schedule'; cron?: string; defaultInput?: Record<string, unknown>; cadence?: string }
  | {
      kind: 'event';
      eventSource?: string;
      mapEventToInput?: (payload: any) => Record<string, unknown>;
      on?: string;
      eventId?: string;
      /**
       * Marks `eventId` as a contract with a producer outside stage7 — a gate
       * scanner, an odds feed, an EHR webhook.
       *
       * Without this the id has to be produced by some Skill in this repo, and
       * the validator rejects it as dead. That is the right default, because
       * most unmatched ids are typos or aspirations. An external producer is a
       * real and legitimate case, but it is a claim someone has to make
       * explicitly: naming the contract turns "prose that can never fire" into
       * "documented, machine-matchable, and checked against the id an external
       * system will actually publish".
       */
      externalEvent?: boolean;
    }
  | { kind: 'data'; condition: string };

export type NativeExecutorKey =
  | 'search'
  | 'weather'
  | 'math'
  | 'files'
  | 'ftp'
  | 'webhook'
  | 'database'
  | 'email'
  | 'vendor'
  | 'data_analysis'
  | 'calendar'
  | 'api_client';

export interface ToolManifest {
  /**
   * Event id this tool emits when it completes; downstream skills subscribe via
   * an event trigger.
   *
   * A list, because one run often changes more than one thing. A coordinator that
   * books an appointment *and* sends the confirmation has two outcomes, and
   * announcing only one leaves the other change with nothing able to react to it.
   * Announcing the run's full set is not a convenience: a Skill that announces one
   * of its two outcomes is asserting the other did not happen.
   */
  emitEvent?: string | string[];
  executor?: NativeExecutorKey;
  /**
   * The external system this Skill integrates with, when it is a named SaaS
   * rather than a generic HTTP endpoint.
   *
   * This was previously declared but never set by any Skill, so an external
   * dependency was only discoverable by grepping handler source for a
   * `process.env` name. Naming the system here is what lets the platform reason
   * about it: a default source for a public system, and a credential shape for
   * a private one.
   */
  vendor?:
    | 'jira'
    | 'confluence'
    | 'slack'
    | 'github'
    | 'workday'
    | 'sap'
    | 'salesforce'
    | 'servicenow'
    | 'google_workspace'
    | 'microsoft_365'
    | 'twilio';
  type?: 'mcp' | 'openapi' | 'code' | 'reasoning' | 'native';
  language?: string;
  sourceCode?: string;
  server?: string;
  urlTemplate?: string;
  actionLabel?: string;
  [key: string]: unknown;
}

export interface Tool {
  id: string;
  name: string;
  description: string;
  type: 'mcp' | 'openapi' | 'code' | 'reasoning' | 'native';
  manifest: ToolManifest;
  inputSchema?: SchemaRecord;
  outputSchema?: SchemaRecord;
  configSchema?: SchemaRecord;
  createdAt: Date;
  updatedAt: Date;
  isSkill?: boolean;
  triggers?: SkillTrigger[];
  reasoningConfig?: Record<string, unknown>;
  externalConfig?: Record<string, unknown>;
  /**
   * Version of this Skill's input, config and output schemas.
   *
   * Stamped onto records on write and used to select hydration adapters on read,
   * so a blueprint deployment can be upgraded without a database migration
   * (ADK_OVERVIEW.md §5).
   */
  schemaVersion?: number;
  /**
   * Whether the runtime must halt for user confirmation before this Skill's
   * handler runs. Set by the author on Skills that act on external systems
   * (ADK_DEVELOPER_GUIDE.md §2.2).
   */
  confirmBeforeSend?: boolean;
  /**
   * What running this Skill does to the world outside its own sandbox (OD-35 D7).
   * `read` and `idempotent-write` runs may be re-attempted after a lost response;
   * `external-side-effect` runs may not — the executor consults the execution
   * receipt before any re-attempt and refuses one whose handler may already have
   * taken effect. Defaults to `external-side-effect`.
   */
  sideEffectClass?: 'read' | 'idempotent-write' | 'external-side-effect';
  domainKnowledge?: string;
  knowledgeIds?: string[];
  actionLabel?: string;
}

export type WorkflowState = 'analysis' | 'recommendation' | 'draft' | 'approved' | 'executed' | 'rejected' | /** A run paused on a clarification checkpoint (OD-35 D6). */ 'waiting-on-user';

export interface StateTransitionEvent {
  from: WorkflowState;
  to: WorkflowState;
  timestamp: Date;
  trigger?: string;
}

export interface WorkflowStateContract {
  states: WorkflowState[];
  transitions: Record<WorkflowState, WorkflowState[]>;
  initial: WorkflowState;
}

export type ExecutionLifecycleState =
  | 'not_started'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'pending_credentials'
  /** The run ended with an awaitInput result and a resumable checkpoint (OD-35 D6). */
  | 'awaiting_input';

export interface ExecutionReconciliation {
  idempotencyKey?: string;
  providerRequestId?: string;
  outcomeKnown?: boolean;
  lookupAttempted?: boolean;
  lookupStatus?: string;
  lookupOutcome?: string;
  duplicatePrevented?: boolean;
  provider?: string;
  note?: string;
  [key: string]: unknown;
}

export interface ToolExecution {
  executionId: string;
  /** Stable client-supplied idempotency key when provided; defaults to executionId. */
  idempotencyKey?: string;
  toolId: string;
  toolName?: string;
  input: Record<string, unknown>;
  output?: Record<string, unknown>;
  error?: string;
  status: ExecutionLifecycleState;
  workflowState?: WorkflowState;
  startedAt: Date;
  completedAt?: Date;
  workspaceId?: string;
  assistantId?: string;
  context?: Record<string, unknown>;
  runtimeWorkflow?: RuntimeWorkflow;
  metadata?: Record<string, unknown>;
  reconciliation?: ExecutionReconciliation;
  updatedAt?: Date;
  /**
   * Why the tool failed and who can fix it. Carried so the agent (and the
   * Mission Director) can adapt instead of being handed a bare "internal server
   * error": `owner: 'self'` means the executor already tried; `agent` means
   * change inputs; `user` means credentials.
   */
  classified?: ClassifiedError;
}

/** Durable execution record used for retrieval/idempotency/credential resume across restarts. */
export interface ExecutionRecord extends ToolExecution {
  version: number;
  pendingCredentialRequest?: CredentialRequest;
}

export interface ToolRegistry {
  tools: Map<string, Tool>;
}

export interface PluginGenerationRequest {
  description: string;
  /** The capability phrase the agent asked for, when supplied separately from the description. */
  capability?: string;
  requirements?: string[];
  context?: Record<string, unknown>;
}

export interface PluginGenerationResult {
  success: boolean;
  tool?: Tool;
  error?: string;
}

export interface CredentialRequest {
  executionId: string;
  idempotencyKey?: string;
  toolId: string;
  toolName: string;
  missingCredentials: Array<{
    key: string;
    source: { vaultSecretId?: string; envVar?: string; configKey?: string; sensitive?: boolean };
    label?: string;
  }>;
  message: string;
  workspaceId?: string;
  assistantId?: string;
  context?: Record<string, unknown>;
}

export interface CredentialSubmission {
  executionId: string;
  toolId: string;
  credentials: Record<string, string>;
  storeInVault?: boolean;
  vaultSecretId?: string;
  idempotencyKey?: string;
}

export class CredentialRequiredError extends Error {
  readonly request: CredentialRequest;

  constructor(request: CredentialRequest) {
    super(request.message);
    this.name = 'CredentialRequiredError';
    this.request = request;
  }
}

export interface ApprovalSummary {
  toolName: string;
  toolId: string;
  action: string;
  object: string | undefined;
  scope: Record<string, unknown>;
  confirmBeforeSend: boolean;
  requiresConfirmation: boolean;
  dryRun: boolean;
  affectedRecords: number;
  expectedSideEffects: string[];
}

export interface ExecutionResult {
  executionId: string;
  idempotencyKey?: string;
  toolId: string;
  toolName?: string;
  status: ExecutionLifecycleState;
  output?: unknown;
  error?: string;
  startedAt: Date;
  completedAt?: Date;
  metadata?: Record<string, unknown>;
  workspaceId?: string;
  assistantId?: string;
  context?: Record<string, unknown>;
  reconciliation?: ExecutionReconciliation;
}

export interface ExecutionRequest {
  tool: Tool;
  input: Record<string, unknown>;
  credentials?: Record<string, string>;
  dryRun?: boolean;
  confirmation?: boolean;
  timeout?: number;
  context?: Record<string, unknown>;
  isSkill?: boolean;
  workspaceId?: string;
  assistantId?: string;
  /** Stable client-supplied idempotency/execution key for dedup + retrieval. */
  executionId?: string;
  idempotencyKey?: string;
  requestId?: string;
}

export interface RuntimeWorkflowAction {
  id: string;
  name: string;
  description: string;
  type: Tool['type'];
  confirmBeforeSend?: boolean;
  isSkill?: boolean;
  available: boolean;
  reason?: string;
  actionLabel?: string;
}

export interface RuntimeWorkflow {
  executionId: string;
  workspaceId?: string;
  assistantId?: string;
  assistant?: string;
  productObject?: string;
  flow?: string;
  skills: RuntimeWorkflowAction[];
  workflowState: WorkflowState;
  nextActions: string[];
  allowedTransitions: WorkflowState[];
  stateHistory: StateTransitionEvent[];
  approvalHistory: WorkspaceApprovalEntry[];
  executionHistory: WorkspaceExecutionEntry[];
  lastResultId?: string;
  context: Record<string, unknown>;
  nextStep?: string;
  generatedAt: string;
}

export interface CreateOrResumeWorkspaceRequest {
  assistant: string;
  productObject: string;
  workspaceId?: string;
  context?: Record<string, unknown>;
}

export interface HandoffRequest {
  id: string;
  sourceContext: string;
  destinationToolId: string;
  destinationToolName: string;
  objectContext: string;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: Date;
  decision?: 'accepted' | 'rejected';
  decisionAt?: Date;
}

export class ConfirmationRequiredError extends Error {
  readonly toolId: string;
  readonly toolName: string;
  readonly summary?: ApprovalSummary;

  constructor(tool: Tool, summary?: ApprovalSummary) {
    super(`Tool "${tool.name}" requires explicit confirmation before execution`);
    this.name = 'ConfirmationRequiredError';
    this.toolId = tool.id;
    this.toolName = tool.name;
    this.summary = summary;
  }
}

export class CrossObjectHandoffError extends Error {
  readonly activeContext: string;
  readonly currentContext: string;
  readonly toolId: string;
  readonly handoffId?: string;

  constructor(activeContext: string, currentContext: string, toolId: string, handoffId?: string) {
    super(`Cross-object handoff rejected: active context "${activeContext}" does not match current context "${currentContext}"`);
    this.name = 'CrossObjectHandoffError';
    this.activeContext = activeContext;
    this.currentContext = currentContext;
    this.toolId = toolId;
    this.handoffId = handoffId;
  }
}

/**
 * Thrown by the Tool Executor when no registered tool can satisfy a
 * capability and the MCP Tool Executive has issued a permission request.
 * The caller presents the request to the user; on grant, the tool is
 * integrated automatically and the execution can be retried.
 */
export class MCPToolDiscoveryRequiredError extends Stage7Error {
  readonly toolId: string;
  readonly toolName: string;
  readonly capability: string;
  readonly permissionRequest: import('../types/mcp-discovery').PermissionRequest;
  readonly candidate?: import('../types/mcp-discovery').MCPToolCandidate;

  constructor(tool: Tool, permissionRequest: import('../types/mcp-discovery').PermissionRequest, candidate?: import('../types/mcp-discovery').MCPToolCandidate) {
    super(`No registered tool provides capability "${permissionRequest.neededCapability}". Permission required to discover and integrate an MCP tool.`, 202);
    this.name = 'MCPToolDiscoveryRequiredError';
    this.toolId = tool.id;
    this.toolName = tool.name;
    this.capability = permissionRequest.neededCapability;
    this.permissionRequest = permissionRequest;
    this.candidate = candidate;
  }

  // Lazy require: ToolPermissionService imports types from this module, so a
  // static import of renderPermissionPrompt would create a cycle.
  toJson(): any {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { renderPermissionPrompt } = require('../services/ToolPermissionService');
    return {
      success: false as const,
      error: this.message,
      permissionRequired: true,
      toolId: this.toolId,
      toolName: this.toolName,
      capability: this.capability,
      request: this.permissionRequest,
      prompt: renderPermissionPrompt(this.permissionRequest),
      candidate: this.candidate,
      statusCode: this.statusCode,
    };
  }
}

export interface AssistantWorkspace {
  workspaceId: string;
  assistant: string;
  productObject: string;
  workflowState: WorkflowState;
  lastResultId?: string;
  nextActions: string[];
  approvalHistory: WorkspaceApprovalEntry[];
  executionHistory: WorkspaceExecutionEntry[];
  stateHistory: StateTransitionEvent[];
  context?: Record<string, unknown>;
  runtimeInputs?: string | Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface WorkspaceApprovalEntry {
  executionId: string;
  toolId: string;
  toolName: string;
  state: WorkflowState;
  actor: string;
  scope: Record<string, unknown>;
  timestamp: Date;
}

export interface WorkspaceExecutionEntry {
  executionId: string;
  toolId: string;
  toolName: string;
  workflowState: WorkflowState;
  status: 'completed' | 'failed';
  startedAt: Date;
  completedAt?: Date;
}

export type RevisionTrigger = 'create' | 'stage_change' | 'state_change' | 'actions_update' | 'approval' | 'execution' | 'result_update' | 'transition' | 'reset' | 'resume';

export interface WorkspaceRevision {
  revisionId: string;
  workspaceId: string;
  trigger: RevisionTrigger;
  workspace?: AssistantWorkspace;
  timestamp: Date;
  metadata?: Record<string, unknown>;
}

export const WORKFLOW_STATE_MACHINE: WorkflowStateContract = {
  states: ['analysis', 'recommendation', 'draft', 'approved', 'executed', 'rejected', 'waiting-on-user'],
  transitions: {
    analysis: ['recommendation', 'rejected', 'waiting-on-user'],
    recommendation: ['draft', 'rejected', 'waiting-on-user'],
    draft: ['approved', 'rejected', 'waiting-on-user'],
    approved: ['executed', 'rejected', 'waiting-on-user'],
    executed: [],
    rejected: ['draft'],
    // A run paused on a clarification checkpoint (OD-35 D6) rests here.
    'waiting-on-user': [],
  },
  initial: 'analysis',
};
