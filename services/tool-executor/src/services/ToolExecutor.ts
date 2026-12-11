import { createContextPolicy } from '../adk';
import { httpRequest, interServiceTimeoutMs, Stage7Error } from '@stage7/shared';
import {
  Tool, ToolExecution, WorkflowState, CredentialRequest, CredentialRequiredError, ConfirmationRequiredError,
  CrossObjectHandoffError, ApprovalSummary, HandoffRequest, RuntimeWorkflow, RuntimeWorkflowAction,
  ExecutionRecord, ExecutionReconciliation,
} from '../types';
import logger from '../utils/logger';
import { ErrorHandler } from '../utils/ErrorHandler';
import type { ClassifiedError } from '../utils/ErrorHandler';
import { SpendLimitReachedError } from '../utils/errors';
import { credentialProvider } from '../services/CredentialProvider';
import { MCPClient, MCPHTTPClient, MCPServerConfig, substituteMcpCredentials } from '../services/MCPClient';
import { randomUUID } from 'node:crypto';
import type { SandboxRuntimeOptions } from '../executors/CodeExecutor';
import { allWorkflows } from '../data/skills';
import type { AssistantWorkflow } from '../adk/workflow-common';
import { AssistantWorkspaceManager } from './AssistantWorkspaceManager';
import type { StoreWrite, EventOrigin } from '../adk/events';
import { failedStoreWrites, storeWriteFailureText, skillOutputWithFailedWrites } from '../adk/events';
import { MAX_EVENT_LOOP_DEPTH } from '../adk/events';
import { createPendingApproval } from '../adk/approvals';
import { pendingApprovalStore as defaultPendingApprovalStore, type PendingApprovalStore } from './PendingApprovalStore';
import { createInMemoryEventLog, type EventLog } from './EventLog';
import { createExecutionRecordStore, type ExecutionRecordStore } from './ExecutionRecordStore';
import { ToolConfigResolver, redactSecrets } from './ToolConfig';
import { ToolDispatcher } from './ToolDispatcher';
import { reconciliationProvider, type ReconciliationProvider } from './ExecutorBindings';
import { ToolEventDispatcher } from './ToolEventDispatcher';
import { recordRunTrace } from './RunTrace';
import { projectHandoff } from '../adk/handoffs';
import { sideEffectClassOf } from '../adk/contracts';
import {
  budgetRefusalReason,
  isRuntimeCompiledSkill,
  resolveEndpointHost,
  createCapabilityBudgetStore,
  type CapabilityBudgetStore,
} from './CapabilityBudgetStore';
import {
  clarificationCheckpointStore,
  DEFAULT_CHECKPOINT_TTL_MS,
  type ClarificationCheckpoint,
  type ClarificationCheckpointStore,
} from './ClarificationCheckpointStore';

const MAX_NESTING_DEPTH = 4;

/**
 * The `awaiting-input` result kind a run emits when it needs a human answer
 * (OD-35 D6). Anything else — including a failed run — is not a checkpoint.
 *
 * A code tool's envelope reaches the executor as the sandbox's raw stdout
 * string under `output`, and the factory wrapper re-emits a handler's returned
 * envelope, so stdout can hold more than one JSON line: scan from the end and
 * take the last line that is an awaiting-input envelope.
 */
function extractAwaitingInput(output: unknown): { question: string; inputField: string } | undefined {
  if (output === null || output === undefined) return undefined;

  // The sandbox result wraps stdout as a string under `output`.
  if (typeof output === 'object' && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    if (typeof record.output === 'string') {
      return extractAwaitingInput(record.output);
    }
    return awaitingInputFromEnvelope(record);
  }

  if (typeof output !== 'string') return undefined;
  const lines = output.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith('{')) continue;
    try {
      const found = awaitingInputFromEnvelope(JSON.parse(line));
      if (found) return found;
    } catch {
      // Not JSON — keep scanning backwards.
    }
  }
  return undefined;
}

function awaitingInputFromEnvelope(value: unknown): { question: string; inputField: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as { status?: unknown; awaitingInput?: unknown };
  if (record.status !== 'awaiting-input' || typeof record.awaitingInput !== 'object' || record.awaitingInput === null) {
    return undefined;
  }
  const detail = record.awaitingInput as { question?: unknown; inputField?: unknown };
  return {
    question: typeof detail.question === 'string' ? detail.question : '',
    inputField: typeof detail.inputField === 'string' && detail.inputField.trim() ? detail.inputField.trim() : 'userAnswer',
  };
}

/**
 * Object-continuity keys, expressed as an ADK context policy so the guard and
 * the policy cannot drift apart.
 *
 * The key list is the executor's own deliberately narrow set. The policy's
 * broader default also contains keys that name an action rather than a product
 * object, so adopting it wholesale would make unrelated skills look like a
 * cross-object handoff. Adding a key here widens what counts as the same
 * object, so treat it as a governance change.
 */
const CONTEXT_POLICY = createContextPolicy({
  objectKeys: [
    'patient', 'patientId', 'jobId', 'campaign', 'campaignId', 'ticket', 'ticketId',
    'case', 'matter', 'lead', 'opportunity', 'event', 'eventId',
  ],
});
const CONTEXT_KEYS = CONTEXT_POLICY.objectKeys;

/**
 * Normalizes a non-skill callee's payload into the `{ success, data }` envelope
 * that every skill already reads off `__execute_tool`.
 *
 * A skill callee emits its own JSON, so the bridge hands that back verbatim and
 * `success`/`data` are present. Every OTHER callee type returns its raw payload
 * instead, and none of them carry a `success` key:
 *
 *   - `reasoning` -> `{ summary, _raw, _model, _provider, _tokensUsed }`
 *   - `native`    -> `{ ...data, durationMs }`, with `success` deliberately
 *                    stripped by dispatch, or `{ error }` on failure
 *   - `openapi`   -> `{ status, data }`
 *   - `mcp`       -> `{ content, isError }`, or `{ error }` on failure
 *
 * So a skill that delegated to one of those and checked `result.success` saw
 * `undefined`, judged the call FAILED, and fell through to a redundant fallback
 * or reported the callee as offline. That is how four successful brain calls
 * were logged as a dead brain. The raw fields are spread through untouched, so
 * callers reading them directly (e.g. `search_web`'s `results`) keep working, and
 * existing keys are never clobbered.
 */
function normalizeNestedPayload(output: unknown): Record<string, unknown> {
  const raw: Record<string, unknown> = output && typeof output === 'object' && !Array.isArray(output)
    ? (output as Record<string, unknown>)
    : {};
  // Already an envelope (a code skill that emitted one, or a payload that
  // carries its own success flag): pass it through untouched.
  if ('success' in raw) return raw;
  const nestedError = (raw as { output?: { error?: unknown } })?.output?.error;
  const failed = raw.isError === true || (raw.error !== undefined && raw.error !== null && raw.error !== '') || (nestedError !== undefined && nestedError !== null && String(nestedError) !== '');
  return {
    ...raw,
    success: !failed,
    // Preserve an HTTP status (openapi) rather than overwriting it with a
    // lifecycle word; only supply a status when the callee did not.
    status: 'status' in raw ? raw.status : (failed ? 'failed' : 'ok'),
    data: 'data' in raw ? raw.data : raw,
    error: raw.error !== undefined ? raw.error : (nestedError !== undefined ? String(nestedError) : null),
  };
}

export type { FtpExecutionOptions, FtpExecutionResult } from '../executors/FtpExecutor';
export type { WebhookDispatchOptions, WebhookDispatchResult } from '../executors/WebhookExecutor';
export type { DatabaseQueryOptions, DatabaseQueryResult } from '../executors/DatabaseExecutor';
export type { FileStorageOptions, FileStorageResult } from '../executors/FileStorageExecutor';
export type { ApprovalSummary } from '../types';

interface PendingCredentialRequest {
executionId: string;
toolId: string;
toolName: string;
tool: Tool;
input: Record<string, unknown>;
request: CredentialRequest;
  credentials: Record<string, string | undefined>;
  opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown>; executionId?: string; idempotencyKey?: string; requestId?: string; [key: string]: unknown };
}

/**
 * Outcome of classifying a repeated idempotent execution request.
 * `fresh` carries the prior record (if any) so callers can reconcile external state.
 */
type ExistingExecutionResolution =
  | { kind: 'in_progress'; record: ExecutionRecord }
  | { kind: 'duplicate'; record: ExecutionRecord }
  | { kind: 'pending_credentials'; record: ExecutionRecord; request: CredentialRequest }
  | { kind: 'fresh'; prior: ExecutionRecord | null };

export class ToolExecutor {
  private mcpClients = new Map<string, MCPClient | MCPHTTPClient>();
  private mcpServerConfigs = new Map<string, MCPServerConfig>();
  private pendingCredentialRequests = new Map<string, PendingCredentialRequest>();
  private pendingCredentialOverrides = new Map<string, Record<string, string>>();
  private nestedExecutionDepth = 0;
  private currentExecutionApproved = false;
  /** The assistant the top-level run belongs to; the `from` side of a delegation contract (OD-35 D5). */
  private currentExecutionAssistantId: string | undefined;
  /**
   * Executions whose handler has been reached (OD-35 D7). Terminal saves spread
   * the ToolExecution result over the record, which would otherwise drop the
   * handlerReached marker; this set lets saveExecutionRecord re-stamp it.
   */
  private handlerReachedExecutions = new Set<string>();
  /** Runtime-compiled skills dispatch only under an active capability budget (OD-35 D4). */
  private readonly capabilityBudgets: CapabilityBudgetStore = createCapabilityBudgetStore();
  /** Awaiting-input runs pause as resumable checkpoints here (OD-35 D6). */
  private readonly clarificationCheckpoints: ClarificationCheckpointStore = clarificationCheckpointStore;
  private activeContextObject: string | null = null;
  private executionStates: Map<string, WorkflowState> = new Map();
  private toolRegistry: Map<string, Tool> | null = null;
  private handoffRequests = new Map<string, HandoffRequest>();
  private executionContexts = new Map<string, { workspaceId?: string; assistantId?: string; context?: Record<string, unknown> }>();
  private workspaceManager: AssistantWorkspaceManager | null = null;
  private readonly config: ToolConfigResolver;
  private readonly dispatcher: ToolDispatcher;
  private readonly events: ToolEventDispatcher;
  private readonly executionRecordStore: ExecutionRecordStore;
  /**
   * Queue of approvals a gated run left behind (§7.3). Injected so a test — or an
   * operator who runs without persistence — can swap it, and so the approve/
   * reject path resolves the same records the gated runs wrote.
   */
  readonly pendingApprovals: PendingApprovalStore;

  constructor(
    toolRegistry?: Map<string, Tool>,
    workspaceManager?: AssistantWorkspaceManager,
    eventLog: EventLog = createInMemoryEventLog(),
    executionRecordStore: ExecutionRecordStore = createExecutionRecordStore(),
    pendingApprovals: PendingApprovalStore = defaultPendingApprovalStore,
  ) {
    this.toolRegistry = toolRegistry || null;
    this.workspaceManager = workspaceManager || null;
    this.executionRecordStore = executionRecordStore;
    this.pendingApprovals = pendingApprovals;
    // Collaborators share the registry / MCP map / override map by reference, so
    // tools registered after construction stay visible to all of them.
    const nestedExecutor = this.nestedExecutorCallback();
    this.config = new ToolConfigResolver(this.pendingCredentialOverrides);
    this.dispatcher = new ToolDispatcher(this.toolRegistry, this.mcpClients, this.config, nestedExecutor);
    this.events = new ToolEventDispatcher(this.toolRegistry, eventLog, nestedExecutor);
  }

  findDownstreamEventTriggers(eventId: string, emitterId?: string): Tool[] {
    return this.events.findDownstreamEventTriggers(eventId, emitterId);
  }

  dispatchEventTrigger(tool: Tool, upstreamData: unknown, workspaceId?: string, loop?: EventOrigin, userId?: string, eventId?: string): Promise<void> {
    return this.events.dispatchEventTrigger(tool, upstreamData, workspaceId, loop, userId, eventId);
  }

  /**
   * The dispatch chain this execution belongs to (§8.5).
   *
   * Read off the context every dispatch path already threads through, so a
   * re-fire that arrives on a later tick carries the depth of the chain that
   * caused it. Absent for a run nothing triggered — a button press or a plain
   * schedule — which starts a chain of its own at depth 0.
   */
  private loopOf(opts?: { context?: Record<string, unknown>; executionId?: string }): EventOrigin | undefined {
    const raw = opts?.context?.__stage7Loop as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== 'object') return undefined;
    const origin = typeof raw.origin === 'string' && raw.origin ? raw.origin : opts?.executionId;
    const depth = Number.isFinite(raw.depth) ? Number(raw.depth) : 0;
    return origin ? { origin, depth } : undefined;
  }

  /**
   * The `__stage7User` marker is how an event-fired run inherits the upstream
   * run's identity (OD-25 D1). Like the loop marker it is a transport for the
   * dispatcher, not an input: it is lifted into the callee's execution context
   * (where `runtimeFor` reads it) and stripped before the Skill sees it.
   */
  private liftUserMarker(input: Record<string, unknown>): { input: Record<string, unknown>; userId?: string } {
    if (!('__stage7User' in input)) return { input };
    const { __stage7User, ...rest } = input;
    const userId = typeof __stage7User === 'string' && __stage7User.trim() ? __stage7User.trim() : undefined;
    return { input: rest, ...(userId ? { userId } : {}) };
  }

  /**
   * The `__stage7Loop` marker is a transport for the dispatcher, not an input.
   * A handler that echoed `input` back into a public payload would otherwise
   * publish internal dispatch bookkeeping, so it is stripped before the Skill
   * sees its input. Read it from `opts.context` instead.
   */
  private stripLoopMarker(input: Record<string, unknown>): Record<string, unknown> {
    if (!('__stage7Loop' in input)) return input;
    const { __stage7Loop: _loop, ...rest } = input;
    void _loop;
    return rest;
  }

  /**
   * Persist a pending approval for a gated run (§7.3).
   *
   * The workspace history entry above records *that* the run stopped; this record
   * is what makes the stop actionable. It carries the resolved input and merged
   * config so the approve path resumes exactly the run the user was shown, the
   * execution id so a re-fired trigger reuses this record instead of stacking a
   * second card, and hashes of both so an approval against a changed
   * configuration is refused rather than silently executed.
   *
   * Best effort by design: a run that cannot queue its approval still throws
   * `ConfirmationRequiredError`, and the caller still sees the confirmation card
   * on the workspace. Losing the queue entry degrades the UX; it does not open a
   * gate.
   */
  private async enqueueApproval(
    tool: Tool,
    input: Record<string, unknown>,
    executionId: string,
    opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown> },
  ): Promise<void> {
    try {
      const config = this.config.resolveSkillConfig(tool, input);
      const trigger = (opts?.context || {}) as Record<string, unknown>;
      const triggerKind = typeof trigger.triggeredBy === 'string'
        ? (trigger.triggeredBy as 'user' | 'schedule' | 'event')
        : 'user';
      const approval = createPendingApproval({
        executionId,
        toolId: tool.id,
        toolName: tool.name,
        assistantId: opts?.assistantId || this.normalizeAssistantId(tool.id),
        ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        triggerKind,
        ...(typeof trigger.triggerKey === 'string' ? { triggerKey: trigger.triggerKey } : {}),
        input,
        config,
        ...(typeof trigger.approvalTtlMs === 'number' ? { ttlMs: trigger.approvalTtlMs } : {}),
      });
      await this.pendingApprovals.save(approval);
      logger.info(
        { executionId, toolId: tool.id, triggerKind, expiresAt: approval.expiresAt },
        'Gated run queued for approval',
      );
      recordRunTrace({
        executionId,
        phase: 'approval',
        event: 'approval.pending',
        detail: { toolId: tool.id, triggerKind, expiresAt: approval.expiresAt },
      });
    } catch (error) {
      logger.warn(
        { executionId, toolId: tool.id, err: error instanceof Error ? error.message : String(error) },
        'Could not queue pending approval; the confirmation card on the workspace is still authoritative',
      );
    }
  }

  /**
   * The per-run values the sandbox needs (§4, §5, §8.5).
   *
   * Assembled here rather than in the dispatcher because only the executor knows
   * this run's id, the chain it belongs to, and the Skill's declared record
   * version. Endpoints are resolved from the Skill's configuration by the runtime
   * itself, so nothing here names a host.
   */
  private runtimeFor(
    tool: Tool,
    executionId: string,
    opts?: { assistantId?: string; context?: Record<string, unknown> },
  ): SandboxRuntimeOptions {
    const declared = (tool as { schemaVersion?: unknown }).schemaVersion;
    const loop = this.loopOf({ ...opts, executionId });
    const userId = this.contextUserId(opts);
    return {
      executionId,
      ...(opts?.assistantId ? { assistantId: opts.assistantId } : {}),
      ...(typeof opts?.context?.tenantId === 'string' ? { tenantId: opts.context.tenantId as string } : {}),
      // Threaded for D2's per-user storage scoping; D1 only carries it.
      ...(userId ? { userId } : {}),
      schemaVersion: typeof declared === 'number' && declared >= 1 ? declared : 1,
      // Continued chain, or a fresh one rooted at this execution.
      loop: loop
        ? { origin: loop.origin, depth: loop.depth, maxDepth: MAX_EVENT_LOOP_DEPTH }
        : { origin: executionId, depth: 0, maxDepth: MAX_EVENT_LOOP_DEPTH },
    };
  }

  /**
   * The run's user, as threaded by the scheduler, the API context, or an
   * event-fired parent (OD-25 D1). Absent for a run nobody owns.
   */
  private contextUserId(opts?: { context?: Record<string, unknown> }): string | undefined {
    const userId = opts?.context?.userId;
    return typeof userId === 'string' && userId.trim() ? userId.trim() : undefined;
  }

  private normalizeAssistantId(assistantId?: string): string {
    return (assistantId || '')
      .replace(/-canonical-assistant$/i, '')
      .replace(/_/g, '-')
      .trim()
      .toLowerCase();
  }

  private findWorkflow(assistantId?: string): AssistantWorkflow | undefined {
    if (!assistantId) return undefined;
    const normalized = this.normalizeAssistantId(assistantId);
    return allWorkflows.find((workflow) => (
      this.normalizeAssistantId(workflow.assistant) === normalized ||
      workflow.assistant.toLowerCase() === assistantId.toLowerCase()
    ));
  }

  /**
   * The assistant a Tool belongs to, by workflow ownership — the same resolution
   * ToolEventDispatcher uses, so a handoff contract names the same assistants on
   * both wiring sites (OD-35 D5).
   */
  private assistantOwnerOf(tool: Tool): string {
    for (const workflow of allWorkflows) {
      if ((workflow.skills ?? []).some((skill) => skill.id === tool.id)) {
        return workflow.assistant.trim().toLowerCase();
      }
    }
    return this.normalizeAssistantId(tool.id);
  }


  private ensureWorkspace(
    tool: Tool,
    input: Record<string, unknown>,
    opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown> }
  ): { workspaceId?: string; workflow?: AssistantWorkflow } {
    if (!this.workspaceManager) {
      return { workspaceId: opts?.workspaceId, workflow: this.findWorkflow(opts?.assistantId) };
    }

    const workflow = this.findWorkflow(opts?.assistantId);
    if (opts?.workspaceId) {
      const existing = this.workspaceManager.getWorkspace(opts.workspaceId);
      if (!existing && workflow) {
        const created = this.workspaceManager.createWorkspace(
          workflow.assistant,
          workflow.productObject,
        );
        if (opts.context) created.context = { ...opts.context };
        return { workspaceId: created.workspaceId, workflow };
      }
      if (existing && opts.context) {
        existing.context = { ...(existing.context || {}), ...opts.context };
        existing.updatedAt = new Date();
        this.workspaceManager.persist();
      }
      return { workspaceId: opts.workspaceId, workflow: workflow || this.findWorkflow(existing?.assistant) };
    }

    if (opts?.assistantId && workflow) {
      const created = this.workspaceManager.createOrResumeWorkspace(
        workflow.assistant,
        workflow.productObject,
        { context: opts.context },
      ).workspace;
      return { workspaceId: created.workspaceId, workflow };
    }

    return { workspaceId: opts?.workspaceId, workflow };
  }

  private recordWorkspaceExecution(
    execution: ToolExecution,
    tool: Tool,
    opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown> },
    workflow?: AssistantWorkflow,
  ): void {
    if (!this.workspaceManager || !opts?.workspaceId || !workflow) return;
    try {
      const workspace = this.workspaceManager.getWorkspace(opts.workspaceId);
      if (!workspace) return;
      this.workspaceManager.recordExecutionFromResult(opts.workspaceId, {
        executionId: execution.executionId,
        toolId: tool.id,
        toolName: tool.name,
        status: execution.status === 'completed' ? 'completed' : 'failed',
        startedAt: execution.startedAt,
        completedAt: execution.completedAt,
        workflowState: execution.workflowState,
      });
      const runtime = this.workspaceManager.buildRuntimeWorkflow(opts.workspaceId, workflow, execution.executionId);
      if (runtime) this.workspaceManager.setNextActions(opts.workspaceId, runtime.nextActions);
    } catch (error) {
      logger.warn({ workspaceId: opts.workspaceId, error: error instanceof Error ? error.message : String(error) }, 'Failed to update workflow workspace');
    }
  }

  private recordWorkspaceApproval(
    tool: Tool,
    input: Record<string, unknown>,
    executionId: string,
    opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown> },
  ): void {
    if (!this.workspaceManager || !opts?.workspaceId) return;
    try {
      const summary = this.generateApprovalSummary(tool, input);
      this.workspaceManager.recordApproval(opts.workspaceId, {
        executionId,
        toolId: tool.id,
        toolName: tool.name,
        state: 'draft',
        actor: 'user',
        scope: summary.scope,
        timestamp: new Date(),
      });
    } catch {
      // Approval history is best-effort; execution safeguards remain authoritative.
    }
  }


  private normalizeExecutionId(requested?: string | null): string | undefined {
    if (typeof requested !== 'string') return undefined;
    const trimmed = requested.trim();
    if (!trimmed || trimmed.length > 200) return undefined;
    if (!/^[A-Za-z0-9._:-]+$/.test(trimmed)) return undefined;
    return trimmed;
  }


  private isCredentialRequiredError(error: unknown): error is CredentialRequiredError & { request: CredentialRequest } {
    if (error instanceof CredentialRequiredError) return true;
    if (!error || typeof error !== 'object') return false;
    const e: any = error;
    return e.name === 'CredentialRequiredError' || (e.request && Array.isArray(e.request.missingCredentials));
  }

  private requestedExecutionId(input: Record<string, unknown>, opts?: { executionId?: string; idempotencyKey?: string; requestId?: string; context?: Record<string, unknown> }): string | undefined {
    const ctx = (opts?.context || {}) as Record<string, unknown>;
    return this.normalizeExecutionId(
      opts?.executionId || opts?.idempotencyKey || opts?.requestId ||
      (input.executionId as string) || (input.idempotencyKey as string) || (input.requestId as string) ||
      (ctx.executionId as string) || (ctx.idempotencyKey as string) || (ctx.requestId as string)
    );
  }

  private isTerminalLifecycle(status?: string): boolean {
    return status === 'completed' || status === 'failed';
  }

  /**
   * Classify a repeated idempotent execution request by loading the stored
   * record. Callers own the response policy per kind: `in_progress` and
   * `duplicate` are short-circuits, `pending_credentials` needs the caller's
   * credential channel, and `fresh` proceeds after external reconciliation.
   */
  private async resolveExistingExecution(executionId: string, resumePending: unknown): Promise<ExistingExecutionResolution> {
    const existing = await this.loadExecutionRecord(executionId);
    if (!existing) return { kind: 'fresh', prior: null };
    if (existing.status === 'in_progress' && !resumePending) return { kind: 'in_progress', record: existing };
    if (this.isTerminalLifecycle(existing.status)) return { kind: 'duplicate', record: existing };
    if (existing.status === 'pending_credentials' && existing.pendingCredentialRequest) {
      return { kind: 'pending_credentials', record: existing, request: existing.pendingCredentialRequest };
    }
    return { kind: 'fresh', prior: existing };
  }

  /**
   * Receipt gate for re-attempts (OD-35 D7): a receipt recording that the
   * handler was reached means the side effect may already have happened, so an
   * `external-side-effect` Skill is never re-attempted on that execution id —
   * the caller gets the stored record back, stamped as receipt-blocked. `read`
   * and `idempotent-write` Skills may be re-attempted freely.
   */
  private receiptBlocksReattempt(tool: Tool, executionId: string, prior: ExecutionRecord | null): ExecutionRecord | null {
    if (!prior || prior.metadata?.handlerReached !== true) return null;
    if (sideEffectClassOf(tool) !== 'external-side-effect') return null;
    logger.warn(
      { executionId, toolId: tool.id, priorStatus: prior.status },
      'Execution receipt shows the handler was reached; external-side-effect Skill will not be re-executed',
    );
    recordRunTrace({
      executionId,
      phase: 'execute',
      event: 'run.skipped',
      reason: 'side-effect-receipt',
      detail: { toolId: tool.id, priorStatus: prior.status },
    });
    const stamped: ExecutionRecord = {
      ...prior,
      metadata: { ...prior.metadata, receiptBlocked: true },
      reconciliation: {
        ...(prior.reconciliation || {}),
        idempotencyKey: executionId,
        duplicatePrevented: true,
        outcomeKnown: prior.reconciliation?.outcomeKnown ?? false,
        note: 'External-side-effect receipt: a prior attempt reached the handler and may have taken effect; not re-executed.',
      },
    };
    return stamped;
  }

  /**
   * Why this run must not dispatch, or null when it may (OD-35 D4). Only
   * runtime-compiled skills are budgeted: the compiler stamps its manifest, and
   * a budget nobody reviewed — or one past its TTL — stops the run before the
   * point of no return. Host allowlists bind native/MCP endpoints only; the
   * compiled code sandbox has no network to allow.
   */
  private capabilityBudgetRefusal(tool: Tool): string | null {
    if (!isRuntimeCompiledSkill(tool)) return null;
    const budget = this.capabilityBudgets.latestForTool(tool.id);
    const { host, unparseable } = resolveEndpointHost(tool);
    const refusal = budgetRefusalReason(budget, new Date(), host, unparseable);
    if (refusal) logger.warn({ toolId: tool.id, budgetId: budget?.id }, `Capability budget refused dispatch: ${refusal}`);
    return refusal;
  }

  /**
   * End the run as a resumable clarification checkpoint (OD-35 D6). The run does
   * not block — nothing in a sandboxed execution can wait on a human — so this
   * persists the question beside the approval store, flips the workflow state to
   * waiting-on-user, and answers with an `awaiting_input` execution.
   */
  private async pauseForClarification(
    tool: Tool,
    input: Record<string, unknown>,
    output: Record<string, unknown>,
    executionId: string,
    startedAt: Date,
    awaitingInput: { question: string; inputField: string },
    opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown> },
  ): Promise<ToolExecution> {
    const triggerContext = (opts?.context || {}) as Record<string, unknown>;
    const checkpoint: ClarificationCheckpoint = {
      executionId,
      toolId: tool.id,
      toolName: tool.name,
      status: 'waiting',
      question: awaitingInput.question,
      inputField: awaitingInput.inputField,
      input,
      ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
      ...(opts?.assistantId ? { assistantId: opts.assistantId } : {}),
      ...(typeof triggerContext.triggerKey === 'string' ? { triggerKey: triggerContext.triggerKey } : {}),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + DEFAULT_CHECKPOINT_TTL_MS).toISOString(),
    };
    await this.clarificationCheckpoints.save(checkpoint);
    this.transitionTo(executionId, 'waiting-on-user');
    this.events.dispatchOutcomeEvent(
      tool, 'aborted', 'awaiting user input', opts?.workspaceId, opts?.assistantId, executionId,
      this.loopOf({ ...opts, executionId }),
    );
    recordRunTrace({
      executionId,
      phase: 'execute',
      event: 'run.paused',
      reason: 'awaiting-input',
      detail: { toolId: tool.id, question: awaitingInput.question },
    });
    logger.info({ executionId, toolId: tool.id }, 'Run paused on a clarification checkpoint');
    const result: ToolExecution = {
      executionId,
      idempotencyKey: executionId,
      toolId: tool.id,
      toolName: tool.name,
      input,
      output: output as Record<string, unknown>,
      status: 'awaiting_input',
      workflowState: this.getWorkflowState(executionId),
      startedAt,
      completedAt: new Date(),
      workspaceId: opts?.workspaceId,
      assistantId: opts?.assistantId,
      context: opts?.context,
    };
    await this.saveExecutionRecord({ ...(result as unknown as { version?: number }), version: 0 } as Parameters<typeof this.saveExecutionRecord>[0]);
    return result;
  }

  /**
   * Resume a paused clarification (OD-35 D6): mark the checkpoint answered and
   * re-dispatch the tool with the answer merged under the checkpoint's input
   * field, as a fresh execution with its own idempotency record.
   */
  async resumeClarification(checkpointExecutionId: string, answer: unknown, answeredBy?: string): Promise<ToolExecution> {
    const checkpoint = await this.clarificationCheckpoints.get(checkpointExecutionId);
    if (!checkpoint) {
      throw new Error(`No clarification checkpoint found for execution ${checkpointExecutionId}.`);
    }
    if (checkpoint.status !== 'waiting') {
      throw new Error(`Clarification checkpoint ${checkpointExecutionId} is ${checkpoint.status}, not waiting for an answer.`);
    }
    const resumedExecutionId = `exec_${randomUUID()}`;
    await this.clarificationCheckpoints.resolve(checkpointExecutionId, 'answered', {
      answer,
      answeredBy,
      answeredAt: new Date().toISOString(),
      resumedExecutionId,
    });
    const tool = this.resolveNestedTool(checkpoint.toolId);
    if (!tool) {
      throw new Error(`Tool ${checkpoint.toolId} from checkpoint ${checkpointExecutionId} is no longer registered.`);
    }
    return this.execute(tool, { ...checkpoint.input, [checkpoint.inputField]: answer }, {
      executionId: resumedExecutionId,
      workspaceId: checkpoint.workspaceId,
      assistantId: checkpoint.assistantId,
      context: { ...(checkpoint.triggerKey ? { triggerKey: checkpoint.triggerKey } : {}) },
    });
  }

  /** Open clarification checkpoints, newest first — the workspace queue (OD-35 D6). */
  async listClarificationCheckpoints(): Promise<ClarificationCheckpoint[]> {
    const waiting = await this.clarificationCheckpoints.list('waiting');
    return waiting.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Stamp a terminal duplicate with the shared reconciliation marker. */
  private withDuplicateReconciliation(record: ExecutionRecord, executionId: string): ExecutionRecord {
    return {
      ...record,
      reconciliation: {
        ...(record.reconciliation || {}),
        idempotencyKey: executionId,
        duplicatePrevented: true,
        outcomeKnown: record.reconciliation?.outcomeKnown ?? true,
        note: record.reconciliation?.note || 'Returned existing execution record for repeated idempotent request.',
      },
    };
  }

  private async loadExecutionRecord(executionId: string): Promise<ExecutionRecord | null> {
    try { return await this.executionRecordStore.get(executionId); } catch (err) {
      logger.warn({ executionId, err: err instanceof Error ? err.message : String(err) }, 'Execution record load failed');
      return null;
    }
  }

  private async saveExecutionRecord(record: ExecutionRecord): Promise<void> {
    // Once a handler has been reached, the marker must survive every later save
    // of the same execution id (OD-35 D7): terminal saves spread the result
    // object over the record, and that object carries no marker of its own.
    const stamped = this.handlerReachedExecutions.has(record.executionId)
      ? { ...record, metadata: { ...(record.metadata || {}), handlerReached: true } }
      : record;
    try {
      await this.executionRecordStore.save({ ...stamped, updatedAt: new Date(), version: (record.version || 0) + 1 });
    } catch (err) {
      logger.warn({ executionId: record.executionId, err: err instanceof Error ? err.message : String(err) }, 'Execution record save failed');
    }
  }

  private executionFromRecord(record: ExecutionRecord): ToolExecution {
    return {
      executionId: record.executionId,
      idempotencyKey: record.idempotencyKey || record.executionId,
      toolId: record.toolId,
      toolName: record.toolName,
      input: record.input || {},
      output: record.output,
      error: record.error,
      status: record.status,
      workflowState: record.workflowState,
      startedAt: record.startedAt ? new Date(record.startedAt) : new Date(),
      completedAt: record.completedAt ? new Date(record.completedAt) : undefined,
      workspaceId: record.workspaceId,
      assistantId: record.assistantId,
      context: record.context,
      runtimeWorkflow: record.runtimeWorkflow,
      metadata: record.metadata,
      reconciliation: record.reconciliation,
      updatedAt: record.updatedAt ? new Date(record.updatedAt) : undefined,
    };
  }

  private mergeExecutionReconciliation(output: unknown, reconciliation?: ExecutionReconciliation): unknown {
    if (!reconciliation) return output;
    const out: Record<string, unknown> = (output && typeof output === 'object' && !Array.isArray(output))
      ? { ...(output as Record<string, unknown>) }
      : { value: output };
    const existing = (out.reconciliation && typeof out.reconciliation === 'object' && !Array.isArray(out.reconciliation))
      ? (out.reconciliation as Record<string, unknown>)
      : {};
    out.reconciliation = { ...existing, ...reconciliation };
    if (reconciliation.idempotencyKey && out.idempotencyKey === undefined) out.idempotencyKey = reconciliation.idempotencyKey;
    if (reconciliation.providerRequestId && out.providerRequestId === undefined) out.providerRequestId = reconciliation.providerRequestId;
    if (reconciliation.outcomeKnown !== undefined && out.outcomeKnown === undefined) out.outcomeKnown = reconciliation.outcomeKnown;
    return out;
  }

  async getExecutionRecord(executionId: string): Promise<ExecutionRecord | null> {
    const key = this.normalizeExecutionId(executionId) || executionId;
    const stored = await this.loadExecutionRecord(key);
    if (stored) {
      if (stored.status === 'pending_credentials' && stored.pendingCredentialRequest) {
        this.restorePendingCredentialRequest(stored);
      }
      return stored;
    }
    const pending = this.pendingCredentialRequests.get(key);
    if (pending) {
      return {
        executionId: key,
        idempotencyKey: key,
        toolId: pending.toolId,
        toolName: pending.toolName,
        input: pending.input,
        status: 'pending_credentials',
        startedAt: new Date(),
        pendingCredentialRequest: pending.request,
        context: pending.opts?.context,
        workspaceId: pending.opts?.workspaceId,
        assistantId: pending.opts?.assistantId,
        version: 1,
      };
    }
    return null;
  }

  private restorePendingCredentialRequest(record: ExecutionRecord): void {
    if (!record.pendingCredentialRequest) return;
    if (this.pendingCredentialRequests.has(record.executionId)) return;
    const tool = this.resolveNestedTool(record.toolId) || ({ id: record.toolId, name: record.toolName || record.toolId } as Tool);
    this.pendingCredentialRequests.set(record.executionId, {
      executionId: record.executionId,
      toolId: record.toolId,
      toolName: record.toolName || tool.name || record.toolId,
      tool,
      input: record.input || {},
      request: record.pendingCredentialRequest,
      credentials: {},
      opts: { workspaceId: record.workspaceId, assistantId: record.assistantId, context: record.context },
    });
  }

  private providerCapability(tool: Tool): ReconciliationProvider {
    return reconciliationProvider(tool.manifest);
  }

  private async reconcileExternalExecution(tool: Tool, input: Record<string, unknown>, idempotencyKey: string, prior?: ExecutionRecord | null): Promise<ExecutionReconciliation | null> {
    const capability = this.providerCapability(tool);
    if (capability === 'unknown') return null;
    const base: ExecutionReconciliation = {
      idempotencyKey,
      provider: capability,
      lookupAttempted: false,
      outcomeKnown: false,
      note: 'No provider outcome lookup available for this executor; do not retry automatically when a prior response was lost.',
    };
    if (capability === 'email') {
      // SMTP/nodemailer has no portable post-send status lookup by client key.
      // Nodemailer accepts `headers` but providers vary; callers should use a provider-specific integration for delivery tracking.
      return {
        ...base,
        note: 'SMTP email delivery outcome cannot be determined by tool-executor after a lost response. Provider accepted requests may or may not have been delivered; use a provider-specific message/status API and pass providerRequestId when available. Automatic retry was avoided for repeated idempotent requests.',
      };
    }
    if (capability === 'webhook' || capability === 'api_client' || capability === 'vendor') {
      // Generic HTTP/provider hooks: support caller-supplied idempotency headers/keys and explicit status lookup URL when available.
      const lookupUrl = (input.reconciliationLookupUrl || input.statusLookupUrl || input.lookupUrl) as string | undefined;
      if (lookupUrl && typeof lookupUrl === 'string') {
        try {
          const res = await fetch(lookupUrl, { method: 'GET', headers: { 'Accept': 'application/json' } });
          const text = await res.text().catch(() => '');
          let body: any = text;
          try { body = text ? JSON.parse(text) : text; } catch { /* not JSON; keep the raw text */ }
          return {
            ...base,
            lookupAttempted: true,
            lookupStatus: String(res.status),
            outcomeKnown: res.ok,
            lookupOutcome: typeof body === 'string' ? body.slice(0, 500) : JSON.stringify(body).slice(0, 500),
            note: res.ok ? 'Provider/status lookup completed.' : 'Provider/status lookup attempted but did not confirm outcome.',
          };
        } catch (err) {
          return { ...base, lookupAttempted: true, outcomeKnown: false, note: `Provider/status lookup failed: ${err instanceof Error ? err.message : String(err)}` };
        }
      }
      return {
        ...base,
        note: prior ? 'Prior execution exists but provider outcome is unknown (no lookup URL/capability configured). Do not assume success or blindly retry.' : 'Provider may accept idempotency headers when supplied, but no outcome lookup was configured. If response is lost, outcome may be unknown.',
      };
    }
    return base;
  }


  async execute(tool: Tool, input: Record<string, unknown>, opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown>; executionId?: string; idempotencyKey?: string; requestId?: string; [key: string]: unknown }): Promise<ToolExecution> {
    const requestedId = this.requestedExecutionId(input, opts);
    const executionId = requestedId || `exec_${randomUUID()}`;
    // A top-level run carries its assistant for the nested delegation path:
    // the `from` side of a handoff contract is the caller's assistant (OD-35 D5).
    if (this.nestedExecutionDepth === 0) this.currentExecutionAssistantId = opts?.assistantId;
    const startedAt = new Date();

    if (requestedId) {
      const resolution = await this.resolveExistingExecution(executionId, opts?.resumePending);
      if (resolution.kind === 'in_progress') return this.executionFromRecord(resolution.record);
      if (resolution.kind === 'duplicate') return this.executionFromRecord(this.withDuplicateReconciliation(resolution.record, executionId));
      if (resolution.kind === 'pending_credentials') {
        // execute() has no credentials channel: hand back the stored record as-is.
        this.restorePendingCredentialRequest(resolution.record);
        return this.executionFromRecord(resolution.record);
      }
      const reconciliation = await this.reconcileExternalExecution(tool, input, executionId, resolution.prior);
      opts = { ...(opts || {}), __reconciliation: reconciliation };
      const receiptBlock = this.receiptBlocksReattempt(tool, executionId, resolution.prior);
      if (receiptBlock) return this.executionFromRecord(receiptBlock);
    }

    await this.saveExecutionRecord({
      executionId,
      idempotencyKey: executionId,
      toolId: tool.id,
      toolName: tool.name,
      input,
      status: 'in_progress',
      startedAt,
      workspaceId: opts?.workspaceId,
      assistantId: opts?.assistantId,
      context: opts?.context,
      reconciliation: (opts as any)?.__reconciliation,
      version: 0,
    });

    if (opts?.workspaceId || opts?.assistantId || opts?.context) {
      this.executionContexts.set(executionId, {
        workspaceId: opts.workspaceId,
        assistantId: opts.assistantId,
        context: opts.context,
      });
    }

    const workspace = this.ensureWorkspace(tool, input, opts);
    if (workspace.workspaceId) opts = { ...opts, workspaceId: workspace.workspaceId };
    const workflow = workspace.workflow;
    input = this.stripLoopMarker(input);

    logger.info({ executionId, idempotencyKey: executionId, toolId: tool.id, toolName: tool.name, toolType: tool.type, workspaceId: opts?.workspaceId, assistantId: opts?.assistantId }, 'Tool execution started');
    recordRunTrace({
      executionId,
      phase: 'execute',
      event: 'run.started',
      detail: { toolId: tool.id, toolType: tool.type, workspaceId: opts?.workspaceId },
    });

    const secretValues: string[] = [];
    try {
      this.enforceConfirmation(tool, input, executionId);
      this.validateSameContext(tool, input);
      const configResult = await this.config.validateConfigSchema(tool, input, executionId);
      if (configResult) {
        this.events.dispatchOutcomeEvent(
          tool, 'aborted', 'invalid or incomplete configuration', opts?.workspaceId, opts?.assistantId, executionId,
        );
        return configResult;
      }
      // Runtime-compiled skills dispatch only under an active capability
      // budget (OD-35 D4); the refusal fires before the point of no return so
      // an unreviewed or expired budget yields a failed run, never a run.
      const budgetRefusal = this.capabilityBudgetRefusal(tool);
      if (budgetRefusal) {
        throw new Error(`Capability budget refused dispatch of ${tool.id}: ${budgetRefusal}`);
      }
      const { resolved, sources } = await this.config.resolveCredentials(tool, input, executionId);
      const hydratedInput = await this.config.hydrateSecretInputs(tool, { ...input, executionId, idempotencyKey: executionId }, secretValues);
      // Point of no return (OD-35 D7): from here the handler may take external
      // effect, so the receipt records that the handler was reached — any later
      // re-attempt consults this before running the handler again.
      await this.saveExecutionRecord({
        executionId,
        idempotencyKey: executionId,
        toolId: tool.id,
        toolName: tool.name,
        input,
        status: 'in_progress',
        startedAt,
        workspaceId: opts?.workspaceId,
        assistantId: opts?.assistantId,
        context: opts?.context,
        reconciliation: (opts as any)?.__reconciliation,
        metadata: { handlerReached: true },
        version: 0,
      });
      this.handlerReachedExecutions.add(executionId);
      const rawOutput = await this.dispatcher.dispatch(tool, hydratedInput, { resolved, sources }, this.runtimeFor(tool, executionId, opts));
      const storedOutput = await this.config.storeSecretOutputs(tool, rawOutput, opts?.context?.tenantId, secretValues);
      const output = redactSecrets(storedOutput, secretValues) as typeof rawOutput;
      this.pendingCredentialOverrides.delete(tool.id);
      // An `awaiting-input` result ends the run as a resumable checkpoint
      // (OD-35 D6): the executor persists the question, flips the workflow state
      // to waiting-on-user, and an answer resumes the work later. The
      // synchronous ctx.chat.ask refusal is untouched — this is the run-level
      // alternative that lets a run stop instead of blocking.
      const awaitingInput = extractAwaitingInput(output);
      if (awaitingInput) {
        return await this.pauseForClarification(tool, input, output, executionId, startedAt, awaitingInput, opts);
      }
      const executionFailed = Boolean(output && output.error !== undefined);
      // A write the run itself recorded as failed (ok === false, OD-25 D4)
      // degrades the run: the change it was for did not land, so the run
      // announces a failed outcome — never created/updated — and the record
      // carries the classified reason next to the write log's evidence.
      const failedWrites = failedStoreWrites(
        (output as { storeWrites?: StoreWrite[] } | undefined)?.storeWrites,
      );
      const degraded = !executionFailed && failedWrites.length > 0;
      const loop = this.loopOf({ ...opts, executionId });
      // `dispatch` reports failure as `{ error }` rather than throwing, so a
      // tool that "succeeded" with an error payload must not emit its event.
      if (!executionFailed && !degraded) {
        this.events.dispatchUpstreamEvents(
          tool, output, opts?.workspaceId, opts?.assistantId, executionId, input,
          (output as { storeWrites?: StoreWrite[] } | undefined)?.storeWrites,
          loop,
          this.contextUserId(opts),
        );
      } else {
        this.events.dispatchOutcomeEvent(
          tool, 'failed', degraded ? storeWriteFailureText(failedWrites) : String(output.error), opts?.workspaceId, opts?.assistantId, executionId, loop,
        );
      }
      const completedAt = new Date();

      logger.info(
        { executionId, toolId: tool.id, status: executionFailed ? 'failed' : 'completed' },
        executionFailed ? 'Tool execution returned a failure result' : 'Tool execution completed',
      );
      if (!executionFailed) this.transitionTo(executionId, 'executed');

      const executorError = typeof output === 'object' && output !== null
        ? (output as { output?: { error?: string } })?.output?.error
        : undefined;

      const reconciliation = (opts as any)?.__reconciliation as ExecutionReconciliation | undefined;
      const mergedOutput = this.mergeExecutionReconciliation(output, reconciliation);
      // A degraded run's failure text names the writes that did not land, so
      // the record shows why a completed run's change never happened.
      const writeFailureText = degraded ? storeWriteFailureText(failedWrites) : undefined;
      // The Skill's own payload must not claim success either: its handler
      // returned before the mirror settled, so its `success: true` and success
      // present card predate the write log's verdict. Rewrite it honestly
      // (OD-25 D4) — the response can never say "saved" over a failed write.
      const finalOutput = degraded
        ? skillOutputWithFailedWrites(mergedOutput, writeFailureText ?? 'store write failed')
        : mergedOutput;
      const failureText = executionFailed
        ? String((mergedOutput as any)?.error ?? output?.error)
        : degraded
          ? writeFailureText
          : executorError !== undefined
            ? String(executorError)
            : undefined;
      // A dispatch result carrying `classified` already says who can fix the
      // failure (the dispatcher classified it where it saw the provider). Honour
      // that; otherwise classify here so every failed run tells the agent what to
      // do rather than handing back an opaque string. A degraded run classifies
      // its write failure the same way (OD-25 D4).
      const dispatchClassified = (output as { classified?: ClassifiedError } | undefined)?.classified;
      const classified = executionFailed
        ? dispatchClassified ?? (failureText ? ErrorHandler.classify(failureText, tool.id) : undefined)
        : degraded
          ? ErrorHandler.classify(writeFailureText ?? 'store write failed', tool.id)
          : undefined;
      const result: ToolExecution = {
        executionId,
        idempotencyKey: executionId,
        toolId: tool.id,
        toolName: tool.name,
        input,
        output: finalOutput as any,
        ...(failureText !== undefined ? { error: failureText } : {}),
        status: executionFailed ? 'failed' : 'completed',
        workflowState: this.getWorkflowState(executionId),
        startedAt,
        completedAt,
        ...(classified ? { classified } : {}),
        workspaceId: opts?.workspaceId,
        assistantId: opts?.assistantId,
        context: opts?.context,
        runtimeWorkflow: workflow ? this.buildRuntimeWorkflow({
          executionId,
          workflow,
          workspaceId: opts?.workspaceId,
          assistantId: opts?.assistantId,
          context: opts?.context,
        }) : undefined,
        reconciliation,
      };
      this.recordWorkspaceExecution(result, tool, opts, workflow);
      await this.saveExecutionRecord({ ...(result as any), version: 0, pendingCredentialRequest: undefined });
      recordRunTrace({
        executionId,
        phase: 'execute',
        event: result.status === 'completed' ? 'run.completed' : 'run.failed',
        ...(failureText !== undefined ? { reason: failureText } : {}),
        detail: { toolId: tool.id, degraded },
      });
      return result;
      } catch (error) {
        if (error instanceof ConfirmationRequiredError) {
          this.events.dispatchOutcomeEvent(
            tool, 'aborted', 'awaiting user confirmation', opts?.workspaceId, opts?.assistantId, executionId,
            this.loopOf({ ...opts, executionId }),
          );
          throw error;
        }
      if (error instanceof SpendLimitReachedError) {
        // The Brain refused the tool's LLM completion at the user's spending
        // cap (OD-5 finding B): rethrow so the route answers 429 with the
        // exact contract body instead of a generic failed execution.
        this.events.dispatchOutcomeEvent(
          tool, 'aborted', 'LLM spending limit reached', opts?.workspaceId, opts?.assistantId, executionId,
        );
        throw error;
      }

      const completedAt = new Date();
      const errorMessage = String(redactSecrets(error instanceof Error ? error.message : String(error), secretValues));
      this.events.dispatchOutcomeEvent(
        tool, 'failed', errorMessage, opts?.workspaceId, opts?.assistantId, executionId,
      );

      logger.error({ executionId, toolId: tool.id, error: errorMessage }, 'Tool execution failed');

      const result: ToolExecution = {
        executionId,
        idempotencyKey: executionId,
        toolId: tool.id,
        toolName: tool.name,
        input,
        error: errorMessage,
        status: 'failed',
        // A thrown failure is still a failure the agent must be able to cope
        // with; classify it so the message it receives is actionable.
        classified: ErrorHandler.classify(errorMessage, tool.id),
        workflowState: this.getWorkflowState(executionId),
        startedAt,
        completedAt,
        workspaceId: opts?.workspaceId,
        assistantId: opts?.assistantId,
        context: opts?.context,
        runtimeWorkflow: workflow ? this.buildRuntimeWorkflow({
          executionId,
          workflow,
          workspaceId: opts?.workspaceId,
          assistantId: opts?.assistantId,
          context: opts?.context,
        }) : undefined,
        reconciliation: (opts as any)?.__reconciliation,
      };
      this.recordWorkspaceExecution(result, tool, opts, workflow);
      await this.saveExecutionRecord({ ...(result as any), version: 0, pendingCredentialRequest: undefined });
      return result;
    }
  }

  async executeOrRequestCredentials(tool: Tool, input: Record<string, unknown>, providedCredentials?: Record<string, string>, opts?: { workspaceId?: string; assistantId?: string; context?: Record<string, unknown>; executionId?: string; idempotencyKey?: string; requestId?: string; [key: string]: unknown }): Promise<ToolExecution | CredentialRequiredError> {
    const requestedId = this.requestedExecutionId(input, opts);
    const executionId = requestedId || `exec_${randomUUID()}`;
    const startedAt = new Date();

    if (requestedId) {
      const resolution = await this.resolveExistingExecution(executionId, opts?.resumePending);
      if (resolution.kind === 'in_progress') return this.executionFromRecord(resolution.record);
      if (resolution.kind === 'duplicate') return this.executionFromRecord(this.withDuplicateReconciliation(resolution.record, executionId));
      if (resolution.kind === 'pending_credentials') {
        this.restorePendingCredentialRequest(resolution.record);
        if (providedCredentials && Object.keys(providedCredentials).length > 0) {
          this.pendingCredentialOverrides.set(tool.id, providedCredentials);
          const resumed = await this.submitCredentials(executionId, { credentials: providedCredentials });
          if (this.isCredentialRequiredError(resumed)) return resumed instanceof CredentialRequiredError ? resumed : new CredentialRequiredError((resumed as any).request);
          return resumed;
        }
        return new CredentialRequiredError(resolution.request);
      }
      const reconciliation = await this.reconcileExternalExecution(tool, input, executionId, resolution.prior);
      (opts as any) = { ...(opts || {}), __reconciliation: reconciliation };
      const receiptBlock = this.receiptBlocksReattempt(tool, executionId, resolution.prior);
      if (receiptBlock) return this.executionFromRecord(receiptBlock);
    }

    await this.saveExecutionRecord({
      executionId,
      idempotencyKey: executionId,
      toolId: tool.id,
      toolName: tool.name,
      input,
      status: 'in_progress',
      startedAt,
      workspaceId: opts?.workspaceId,
      assistantId: opts?.assistantId,
      context: opts?.context,
      reconciliation: (opts as any)?.__reconciliation,
      version: 0,
    });

    if (opts?.workspaceId || opts?.assistantId || opts?.context) {
      this.executionContexts.set(executionId, {
        workspaceId: opts.workspaceId,
        assistantId: opts.assistantId,
        context: opts.context,
      });
    }

    const workspace = this.ensureWorkspace(tool, input, opts);
    if (workspace.workspaceId) opts = { ...opts, workspaceId: workspace.workspaceId };
    const workflow = workspace.workflow;
    input = this.stripLoopMarker(input);

    logger.info({ executionId, idempotencyKey: executionId, toolId: tool.id, toolName: tool.name, toolType: tool.type, workspaceId: opts?.workspaceId, assistantId: opts?.assistantId }, 'Tool execution started');

    if (providedCredentials && Object.keys(providedCredentials).length > 0) {
      this.pendingCredentialOverrides.set(tool.id, providedCredentials);
    }

    const secretValues: string[] = [];
    try {
      this.enforceConfirmation(tool, input, executionId);
      this.validateSameContext(tool, input);
      const configResult = await this.config.validateConfigSchema(tool, input, executionId);
      if (configResult) {
        this.events.dispatchOutcomeEvent(
          tool, 'aborted', 'invalid or incomplete configuration', opts?.workspaceId, opts?.assistantId, executionId,
        );
        return configResult;
      }
      // Runtime-compiled skills dispatch only under an active capability
      // budget (OD-35 D4); the refusal fires before the point of no return so
      // an unreviewed or expired budget yields a failed run, never a run.
      const budgetRefusal = this.capabilityBudgetRefusal(tool);
      if (budgetRefusal) {
        throw new Error(`Capability budget refused dispatch of ${tool.id}: ${budgetRefusal}`);
      }
      const { resolved, sources } = await this.config.resolveCredentials(tool, input, executionId);
      const hydratedInput = await this.config.hydrateSecretInputs(tool, { ...input, executionId, idempotencyKey: executionId }, secretValues);
      // Point of no return (OD-35 D7): from here the handler may take external
      // effect, so the receipt records that the handler was reached — any later
      // re-attempt consults this before running the handler again.
      await this.saveExecutionRecord({
        executionId,
        idempotencyKey: executionId,
        toolId: tool.id,
        toolName: tool.name,
        input,
        status: 'in_progress',
        startedAt,
        workspaceId: opts?.workspaceId,
        assistantId: opts?.assistantId,
        context: opts?.context,
        reconciliation: (opts as any)?.__reconciliation,
        metadata: { handlerReached: true },
        version: 0,
      });
      this.handlerReachedExecutions.add(executionId);
      const rawOutput = await this.dispatcher.dispatch(tool, hydratedInput, { resolved, sources }, this.runtimeFor(tool, executionId, opts));
      const storedOutput = await this.config.storeSecretOutputs(tool, rawOutput, opts?.context?.tenantId, secretValues);
      const output = redactSecrets(storedOutput, secretValues) as typeof rawOutput;
      this.pendingCredentialOverrides.delete(tool.id);
      // An `awaiting-input` result ends the run as a resumable checkpoint
      // (OD-35 D6): the executor persists the question, flips the workflow state
      // to waiting-on-user, and an answer resumes the work later. The
      // synchronous ctx.chat.ask refusal is untouched — this is the run-level
      // alternative that lets a run stop instead of blocking.
      const awaitingInput = extractAwaitingInput(output);
      if (awaitingInput) {
        return await this.pauseForClarification(tool, input, output, executionId, startedAt, awaitingInput, opts);
      }
      const executionFailed = Boolean(output && output.error !== undefined);
      // A write the run itself recorded as failed (ok === false, OD-25 D4)
      // degrades the run: the change it was for did not land, so the run
      // announces a failed outcome — never created/updated — and the record
      // carries the classified reason next to the write log's evidence.
      const failedWrites = failedStoreWrites(
        (output as { storeWrites?: StoreWrite[] } | undefined)?.storeWrites,
      );
      const degraded = !executionFailed && failedWrites.length > 0;
      const loop = this.loopOf({ ...opts, executionId });
      // `dispatch` reports failure as `{ error }` rather than throwing, so a
      // tool that "succeeded" with an error payload must not emit its event.
      if (!executionFailed && !degraded) {
        this.events.dispatchUpstreamEvents(
          tool, output, opts?.workspaceId, opts?.assistantId, executionId, input,
          (output as { storeWrites?: StoreWrite[] } | undefined)?.storeWrites,
          loop,
          this.contextUserId(opts),
        );
      } else {
        this.events.dispatchOutcomeEvent(
          tool, 'failed', degraded ? storeWriteFailureText(failedWrites) : String(output.error), opts?.workspaceId, opts?.assistantId, executionId, loop,
        );
      }
      const completedAt = new Date();

      logger.info(
        { executionId, toolId: tool.id, status: executionFailed ? 'failed' : 'completed' },
        executionFailed ? 'Tool execution returned a failure result' : 'Tool execution completed',
      );
      if (!executionFailed) this.transitionTo(executionId, 'executed');

      const executorError = typeof output === 'object' && output !== null
        ? (output as { output?: { error?: string } })?.output?.error
        : undefined;

      const reconciliation = (opts as any)?.__reconciliation as ExecutionReconciliation | undefined;
      const mergedOutput = this.mergeExecutionReconciliation(output, reconciliation);
      // A degraded run's failure text names the writes that did not land, so
      // the record shows why a completed run's change never happened.
      const writeFailureText = degraded ? storeWriteFailureText(failedWrites) : undefined;
      // The Skill's own payload must not claim success either: its handler
      // returned before the mirror settled, so its `success: true` and success
      // present card predate the write log's verdict. Rewrite it honestly
      // (OD-25 D4) — the response can never say "saved" over a failed write.
      const finalOutput = degraded
        ? skillOutputWithFailedWrites(mergedOutput, writeFailureText ?? 'store write failed')
        : mergedOutput;
      const failureText = executionFailed
        ? String((mergedOutput as any)?.error ?? output?.error)
        : degraded
          ? writeFailureText
          : executorError !== undefined
            ? String(executorError)
            : undefined;
      // A dispatch result carrying `classified` already says who can fix the
      // failure (the dispatcher classified it where it saw the provider). Honour
      // that; otherwise classify here so every failed run tells the agent what to
      // do rather than handing back an opaque string. A degraded run classifies
      // its write failure the same way (OD-25 D4).
      const dispatchClassified = (output as { classified?: ClassifiedError } | undefined)?.classified;
      const classified = executionFailed
        ? dispatchClassified ?? (failureText ? ErrorHandler.classify(failureText, tool.id) : undefined)
        : degraded
          ? ErrorHandler.classify(writeFailureText ?? 'store write failed', tool.id)
          : undefined;
      const result: ToolExecution = {
        executionId,
        idempotencyKey: executionId,
        toolId: tool.id,
        toolName: tool.name,
        input,
        output: finalOutput as any,
        ...(failureText !== undefined ? { error: failureText } : {}),
        status: executionFailed ? 'failed' : 'completed',
        workflowState: this.getWorkflowState(executionId),
        startedAt,
        completedAt,
        ...(classified ? { classified } : {}),
        workspaceId: opts?.workspaceId,
        assistantId: opts?.assistantId,
        context: opts?.context,
        runtimeWorkflow: workflow ? this.buildRuntimeWorkflow({
          executionId,
          workflow,
          workspaceId: opts?.workspaceId,
          assistantId: opts?.assistantId,
          context: opts?.context,
        }) : undefined,
        reconciliation,
      };
      this.recordWorkspaceExecution(result, tool, opts, workflow);
      await this.saveExecutionRecord({ ...(result as any), version: 0, pendingCredentialRequest: undefined });
      return result;
    } catch (error) {
      const completedAt = new Date();

      if (this.isCredentialRequiredError(error)) {
        this.events.dispatchOutcomeEvent(
          tool, 'aborted', 'missing credentials', opts?.workspaceId, opts?.assistantId, executionId,
        );
        const request = (error as any).request as CredentialRequest;
        request.executionId = executionId;
        request.idempotencyKey = executionId;
        request.workspaceId = opts?.workspaceId;
        request.assistantId = opts?.assistantId;
        request.context = opts?.context;
        this.pendingCredentialRequests.set(executionId, {
          executionId,
          toolId: tool.id,
          toolName: tool.name,
          tool,
          input,
          request,
          credentials: request.missingCredentials.reduce((acc, mc) => ({ ...acc, [mc.key]: undefined }), {}),
          opts,
        });
        await this.saveExecutionRecord({
          executionId,
          idempotencyKey: executionId,
          toolId: tool.id,
          toolName: tool.name,
          input,
          status: 'pending_credentials',
          startedAt,
          workspaceId: opts?.workspaceId,
          assistantId: opts?.assistantId,
          context: opts?.context,
          pendingCredentialRequest: request,
          reconciliation: (opts as any)?.__reconciliation,
          version: 0,
        });
        return new CredentialRequiredError(request);
      }
      if (error instanceof ConfirmationRequiredError) {
        this.events.dispatchOutcomeEvent(
          tool, 'aborted', 'awaiting user confirmation', opts?.workspaceId, opts?.assistantId, executionId,
        );
        this.recordWorkspaceApproval(tool, input, executionId, opts);
        await this.enqueueApproval(tool, input, executionId, opts);
        throw error;
      }
      if (error instanceof SpendLimitReachedError) {
        // The Brain refused the tool's LLM completion at the user's spending
        // cap (OD-5 finding B): rethrow so the route answers 429 with the
        // exact contract body instead of a generic failed execution.
        this.events.dispatchOutcomeEvent(
          tool, 'aborted', 'LLM spending limit reached', opts?.workspaceId, opts?.assistantId, executionId,
        );
        throw error;
      }

      const errorMessage = String(redactSecrets(error instanceof Error ? error.message : String(error), secretValues));
      this.events.dispatchOutcomeEvent(
        tool, 'failed', errorMessage, opts?.workspaceId, opts?.assistantId, executionId,
      );
      logger.error({ executionId, toolId: tool.id, error: errorMessage }, 'Tool execution failed');

      const result: ToolExecution = {
        executionId,
        idempotencyKey: executionId,
        toolId: tool.id,
        toolName: tool.name,
        input,
        error: errorMessage,
        status: 'failed',
        // A thrown failure is still a failure the agent must be able to cope
        // with; classify it so the message it receives is actionable.
        classified: ErrorHandler.classify(errorMessage, tool.id),
        workflowState: this.getWorkflowState(executionId),
        startedAt,
        completedAt,
        workspaceId: opts?.workspaceId,
        assistantId: opts?.assistantId,
        context: opts?.context,
        runtimeWorkflow: workflow ? this.buildRuntimeWorkflow({
          executionId,
          workflow,
          workspaceId: opts?.workspaceId,
          assistantId: opts?.assistantId,
          context: opts?.context,
        }) : undefined,
        reconciliation: (opts as any)?.__reconciliation,
      };
      this.recordWorkspaceExecution(result, tool, opts, workflow);
      await this.saveExecutionRecord({ ...(result as any), version: 0, pendingCredentialRequest: undefined });
      return result;
    }
  }

  async generatePlugin(request: { description: string; requirements?: string[]; context?: Record<string, unknown> }): Promise<{ success: boolean; tool?: Tool; error?: string }> {
    return this.dispatcher.generatePlugin(request);
  }

  async healCodeTool(tool: Tool, input: Record<string, unknown>, errorMessage: string): Promise<{ success: boolean; fixedSourceCode?: string; error?: string }> {
    return this.dispatcher.healCodeTool(tool, input, errorMessage);
  }

registerMCPServer(config: MCPServerConfig): void {
this.mcpServerConfigs.set(config.id, config);
if (config.url) {
this.mcpClients.set(config.id, new MCPHTTPClient(config));
} else {
this.mcpClients.set(config.id, new MCPClient(config));
}
logger.info({ serverId: config.id, name: config.name }, 'MCP server registered');
}

/**
 * Register an MCP server whose env/header values may reference vault-backed
 * credentials: declare `credentials` sources and use `${credentials.<key>}`
 * placeholders in `env`/`headers`. Sources resolve through CredentialProvider
 * (vault first, then env) at registration; an unresolved placeholder fails
 * registration loudly instead of starting a server that cannot authenticate.
 */
async registerMCPServerWithCredentials(config: MCPServerConfig): Promise<void> {
  const declarations = config.credentials || [];
  const resolved: Record<string, string | undefined> = {};
  for (const declaration of declarations) {
    resolved[declaration.key] = await credentialProvider.resolve({
      vaultSecretId: declaration.vaultSecretId,
      envVar: declaration.envVar,
    });
  }
  const { env, headers, missing } = substituteMcpCredentials(config, resolved);
  if (missing) {
    throw new Error(
      `MCP server '${config.id}' declares credentials ${declarations.map((d) => d.key).join(', ') || '(none)'}, ` +
      `but the ${missing.map} placeholder \${credentials.${missing.key}} could not be resolved. ` +
      `Store the credential in the Vault or set its environment variable.`,
    );
  }
  this.registerMCPServer({ ...config, env, headers, credentials: declarations });
}

unregisterMCPServer(id: string): void {
const client = this.mcpClients.get(id);
if (client instanceof MCPClient) {
client.disconnect().catch(() => {});
}
this.mcpClients.delete(id);
this.mcpServerConfigs.delete(id);
}

async getCredentialRequest(executionId: string): Promise<CredentialRequest | undefined> {
  const key = this.normalizeExecutionId(executionId) || executionId;
  const pending = this.pendingCredentialRequests.get(key);
  if (pending?.request) return pending.request;
  const record = await this.getExecutionRecord(key);
  return record?.pendingCredentialRequest;
}

async submitCredentials(executionId: string, submission: { credentials: Record<string, string>; storeInVault?: boolean; vaultSecretId?: string; idempotencyKey?: string }): Promise<ToolExecution | CredentialRequiredError> {
  const key = this.normalizeExecutionId(executionId) || executionId;
  let pending = this.pendingCredentialRequests.get(key);
  if (!pending) {
    const record = await this.getExecutionRecord(key);
    if (record?.pendingCredentialRequest) this.restorePendingCredentialRequest(record);
    pending = this.pendingCredentialRequests.get(key);
  }
  if (!pending) {
    const existing = await this.getExecutionRecord(key);
    if (existing && this.isTerminalLifecycle(existing.status)) return this.executionFromRecord(existing);
    if (!existing) {
      throw new Stage7Error(
        'The original tool execution record is unavailable; its outcome must be verified before repeating the action.',
        409,
        { code: 'EXECUTION_RECORD_UNAVAILABLE', executionId: key },
      );
    }
    throw new Stage7Error('The tool execution is not awaiting credentials.', 409, { executionId: key, status: existing.status });
  }

const resolvedCredentials: Record<string, string> = {};
for (const [key, submittedValue] of Object.entries(submission.credentials)) {
const vaultReference = submittedValue.match(/^vault:\/\/([a-zA-Z0-9._-]+)$/);
if (!vaultReference) {
resolvedCredentials[key] = submittedValue;
continue;
}

let storedValue: string | undefined;
try {
storedValue = await credentialProvider.resolve({ vaultSecretId: vaultReference[1] });
} catch (error) {
// The vault could not be asked (no service identity, auth service or vault
// down). That is not the user's mistake and not a missing secret: answer
// 503 and keep the cause so the mission can report what to fix.
logger.error({ executionId, credentialKey: key, err: error instanceof Error ? error.message : String(error) }, 'Could not reach the vault to resolve a submitted credential');
throw new Stage7Error(
`The submitted Vault value for credential "${key}" could not be read because the Vault lookup failed: ${error instanceof Error ? error.message : String(error)}`,
(error as { statusCode?: unknown })?.statusCode === 503 ? 503 : 502,
{ credentialKey: key, executionId },
);
}
if (storedValue === undefined) {
throw new Stage7Error(
`The submitted Vault reference for credential "${key}" does not resolve to a stored secret (vault://${vaultReference[1]}).`,
422,
{ credentialKey: key, executionId },
);
}

let credentialValue = storedValue;
if (storedValue.trimStart().startsWith('{')) {
let bundle: unknown;
try {
bundle = JSON.parse(storedValue) as unknown;
} catch {
throw new Stage7Error(
`The submitted Vault credential bundle for "${key}" is not valid JSON.`,
422,
{ credentialKey: key, executionId },
);
}
if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
throw new Stage7Error(
`The submitted Vault credential bundle for "${key}" must be a JSON object.`,
422,
{ credentialKey: key, executionId },
);
}
const fieldValue = (bundle as Record<string, unknown>)[key];
if (typeof fieldValue !== 'string') {
throw new Stage7Error(
`The submitted credential bundle is missing a string value for "${key}".`,
422,
{ credentialKey: key, executionId },
);
}
credentialValue = fieldValue;
}
resolvedCredentials[key] = credentialValue;
}

this.pendingCredentialOverrides.set(pending.tool.id, resolvedCredentials);

if (submission.storeInVault && submission.vaultSecretId) {
try {
    const vaultUrl = process.env.VAULT_URL || 'http://vault:4000';
    await httpRequest(`${vaultUrl}/secrets/${submission.vaultSecretId}/encrypt`, {
method: 'POST',
headers: { 'Content-Type': 'application/json' },
body: JSON.stringify({ plaintext: JSON.stringify(submission.credentials) }),
timeoutMs: interServiceTimeoutMs(),
});
logger.info({ executionId, vaultSecretId: submission.vaultSecretId }, 'Credentials stored in Vault');
} catch (err) {
logger.warn({ executionId, err: err instanceof Error ? err.message : String(err) }, 'Failed to store credentials in Vault');
}
}

  this.pendingCredentialRequests.delete(key);
  await this.saveExecutionRecord({
    executionId: key,
    idempotencyKey: key,
    toolId: pending.toolId,
    toolName: pending.toolName,
    input: pending.input,
    status: 'in_progress',
    startedAt: new Date(),
    workspaceId: pending.opts?.workspaceId,
    assistantId: pending.opts?.assistantId,
    context: pending.opts?.context,
    version: 0,
  });
  return this.executeOrRequestCredentials(pending.tool, pending.input, undefined, { ...(pending.opts || {}), executionId: key, idempotencyKey: key, resumePending: true });
}

async retryExecution(executionId: string): Promise<ToolExecution | CredentialRequiredError> {
  const key = this.normalizeExecutionId(executionId) || executionId;
  let pending = this.pendingCredentialRequests.get(key);
  if (!pending) {
    const record = await this.getExecutionRecord(key);
    if (record?.pendingCredentialRequest) this.restorePendingCredentialRequest(record);
    pending = this.pendingCredentialRequests.get(key);
  }
  if (!pending) throw new Error(`No pending execution to retry for ${key}`);
  this.pendingCredentialRequests.delete(key);
  // A retry re-saves the receipt as in_progress; it must carry the prior
  // metadata through, or the handlerReached marker (OD-35 D7) would be lost
  // and a retried external-side-effect Skill would re-execute its side effect.
  const priorReceipt = await this.loadExecutionRecord(key);
  await this.saveExecutionRecord({
    executionId: key, idempotencyKey: key, toolId: pending.toolId, toolName: pending.toolName, input: pending.input,
    status: 'in_progress', startedAt: new Date(), workspaceId: pending.opts?.workspaceId, assistantId: pending.opts?.assistantId,
    context: pending.opts?.context, metadata: priorReceipt?.metadata, version: 0,
  });
  return this.executeOrRequestCredentials(pending.tool, pending.input, undefined, { ...(pending.opts || {}), executionId: key, idempotencyKey: key, resumePending: true });
}

  private enforceConfirmation(tool: Tool, input: Record<string, unknown>, executionId: string): void {
    const confirmBeforeSend = tool.confirmBeforeSend === true || (tool.manifest?.confirmBeforeSend === true);
    // Every execution re-derives its own gate, so reset the approval marker here
    // rather than letting a previous run's approval leak into this one.
    if (this.nestedExecutionDepth === 0) {
      this.currentExecutionApproved = false;
    }
    if (!confirmBeforeSend) {
      this.setWorkflowState(executionId, 'analysis');
      return;
    }
    const hasDryRun = input.dryRun === true;
    const hasConfirmation = input.confirmation === true;
    if (!hasDryRun && !hasConfirmation) {
      this.setWorkflowState(executionId, 'draft');
      const summary = this.generateApprovalSummary(tool, input);
      logger.info({ executionId, toolId: tool.id, summary }, 'Confirmation required for tool execution');
      throw new ConfirmationRequiredError(tool, summary);
    }
    if (hasConfirmation) {
      this.currentExecutionApproved = true;
      this.transitionTo(executionId, 'approved');
    } else {
      this.setWorkflowState(executionId, 'analysis');
    }
  }

  generateApprovalSummary(tool: Tool, input: Record<string, unknown>): ApprovalSummary {
    const manifest = tool.manifest || {};
    const action = (manifest.action as string) || (manifest.system as string) || tool.name;
    const objectKeys = ['object', 'patient', 'campaign', 'ticket', 'account', 'event', 'lead', 'opportunity'];
    let object: string | undefined;
    for (const key of objectKeys) {
      const val = input[key];
      if (val !== undefined && val !== null && val !== '') {
        object = typeof val === 'string' ? val : JSON.stringify(val);
        break;
      }
    }
    const scope: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      if (key === 'dryRun' || key === 'confirmation') continue;
      scope[key] = value;
    }
    const confirmBeforeSend = tool.confirmBeforeSend === true || (tool.manifest?.confirmBeforeSend === true);
    const affectedRecords = this.countAffectedRecords(input);
    const expectedSideEffects = this.inferSideEffects(action, input);
    return {
      toolName: tool.name,
      toolId: tool.id,
      action,
      object,
      scope,
      confirmBeforeSend,
      requiresConfirmation: confirmBeforeSend,
      dryRun: input.dryRun === true,
      affectedRecords,
      expectedSideEffects,
    };
  }

  previewAction(tool: Tool, input: Record<string, unknown>): ApprovalSummary {
    return this.generateApprovalSummary(tool, input);
  }

  private countAffectedRecords(input: Record<string, unknown>): number {
    const arrayKeys = ['records', 'items', 'patients', 'patients', 'leads', 'tickets', 'campaigns', 'accounts', 'events', 'opportunities', 'results', 'rows', 'entries', 'records', 'invoices', 'orders'];
    for (const key of arrayKeys) {
      const val = input[key];
      if (Array.isArray(val)) return val.length;
    }
    if (input.operation && (input.operation === 'delete' || input.operation === 'remove' || input.operation === 'update' || input.operation === 'resolve')) {
      return 1;
    }
    return 0;
  }

  private inferSideEffects(action: string, input: Record<string, unknown>): string[] {
    const effects: string[] = [];
    if (input.dryRun === true) {
      effects.push('dry-run: no changes will be persisted');
    }
    const actionLower = action.toLowerCase();
    if (actionLower.includes('create') || actionLower.includes('add') || actionLower.includes('new')) {
      effects.push('creates new record(s)');
    }
    if (actionLower.includes('update') || actionLower.includes('edit') || actionLower.includes('modify')) {
      effects.push('updates existing record(s)');
    }
    if (actionLower.includes('delete') || actionLower.includes('remove') || actionLower.includes('destroy')) {
      effects.push('deletes record(s)');
    }
    if (actionLower.includes('send') || actionLower.includes('dispatch') || actionLower.includes('publish') || actionLower.includes('submit')) {
      effects.push('sends or dispatches to external system');
    }
    if (actionLower.includes('approve') || actionLower.includes('accept') || actionLower.includes('confirm')) {
      effects.push('changes approval state');
    }
    if (actionLower.includes('escalate') || actionLower.includes('flag') || actionLower.includes('alert')) {
      effects.push('triggers notification or escalation');
    }
    if (effects.length === 0) {
      effects.push('executes tool operation');
    }
    return effects;
  }

  private extractContext(input: Record<string, unknown>): string | null {
    for (const key of CONTEXT_KEYS) {
      if (input[key] !== undefined && input[key] !== null && input[key] !== '') {
        const val = input[key];
        if (typeof val === 'string') return `${key}:${val}`;
        if (Array.isArray(val) && val.length > 0) return `${key}:${val.map(String).join(',')}`;
        if (typeof val === 'object') return `${key}:${JSON.stringify(val).slice(0, 60)}`;
      }
    }
    return null;
  }

  private validateSameContext(tool: Tool, input: Record<string, unknown>): void {
    const currentContext = this.extractContext(input);
    if (currentContext && this.activeContextObject && this.activeContextObject !== currentContext) {
      const handoffId = `ho_${randomUUID()}`;
      this.handoffRequests.set(handoffId, {
        id: handoffId,
        sourceContext: this.activeContextObject,
        destinationToolId: tool.id,
        destinationToolName: tool.name,
        objectContext: currentContext,
        status: 'pending',
        createdAt: new Date(),
      });
      logger.error({ activeContext: this.activeContextObject, currentContext, toolId: tool.id, handoffId }, 'Cross-object handoff rejected');
      throw new CrossObjectHandoffError(this.activeContextObject, currentContext, tool.id, handoffId);
    }
    if (currentContext) {
      this.activeContextObject = currentContext;
    }
  }

  requestHandoff(destinationToolId: string, destinationToolName: string, objectContext: string): HandoffRequest {
    const id = `ho_${randomUUID()}`;
    const request: HandoffRequest = {
      id,
      sourceContext: this.activeContextObject || '',
      destinationToolId,
      destinationToolName,
      objectContext,
      status: 'pending',
      createdAt: new Date(),
    };
    this.handoffRequests.set(id, request);
    return request;
  }

  acceptHandoff(handoffId: string): boolean {
    const request = this.handoffRequests.get(handoffId);
    if (!request || request.status !== 'pending') return false;
    request.status = 'accepted';
    request.decision = 'accepted';
    request.decisionAt = new Date();
    this.activeContextObject = request.objectContext;
    return true;
  }

  rejectHandoff(handoffId: string): boolean {
    const request = this.handoffRequests.get(handoffId);
    if (!request || request.status !== 'pending') return false;
    request.status = 'rejected';
    request.decision = 'rejected';
    request.decisionAt = new Date();
    return true;
  }

  getHandoffRequest(handoffId: string): HandoffRequest | undefined {
    return this.handoffRequests.get(handoffId);
  }

  getHandoffRequests(): HandoffRequest[] {
    return [...this.handoffRequests.values()];
  }

  private readonly stateTransitions: Record<WorkflowState, WorkflowState[]> = {
    analysis: ['recommendation', 'rejected', 'waiting-on-user'],
    recommendation: ['draft', 'rejected', 'waiting-on-user'],
    draft: ['approved', 'rejected', 'waiting-on-user'],
    approved: ['executed', 'rejected', 'waiting-on-user'],
    executed: [],
    rejected: ['draft'],
    // A run paused on a clarification checkpoint (OD-35 D6). It is a resting
    // state: the answer resumes work as a fresh execution, and this one's
    // record keeps the question as its audit trail.
    'waiting-on-user': [],
  };

  private setWorkflowState(executionId: string, state: WorkflowState): void {
    this.executionStates.set(executionId, state);
  }

  private getWorkflowState(executionId: string): WorkflowState | undefined {
    return this.executionStates.get(executionId);
  }

  private transitionTo(executionId: string, state: WorkflowState): boolean {
    const current = this.getWorkflowState(executionId);
    if (!current) {
      this.setWorkflowState(executionId, state);
      return true;
    }
    const allowed = this.stateTransitions[current];
    if (allowed && allowed.includes(state)) {
      this.setWorkflowState(executionId, state);
      return true;
    }
    return false;
  }

  private nestedExecutorCallback(): (toolId: string, input: Record<string, unknown>) => Promise<Record<string, unknown>> {
    return async (toolId: string, input: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (this.nestedExecutionDepth >= MAX_NESTING_DEPTH) {
        return { success: false, error: `Maximum nesting depth (${MAX_NESTING_DEPTH}) exceeded for tool: ${toolId}` };
      }

      const callee = this.resolveNestedTool(toolId);
      if (!callee) {
        const classified = ErrorHandler.classify(`Tool not found: ${toolId}`, toolId);
        return {
          success: false,
          error: classified.userMessage,
          status: 'not-connected',
          classified: { category: classified.category, severity: classified.severity, message: classified.message, userMessage: classified.userMessage, retryable: classified.retryable },
        };
      }
      // Skills are allowed to delegate to lower-order skills. MAX_NESTING_DEPTH is the real
      // recursion guard, so an isSkill check here only disabled the delegation half of every
      // composite skill (the caller swallowed the refusal and still reported success).
      // A gated skill that would really act still needs approval: a dry run is safe to
      // nest, a live one is not.
      // The approval the caller already cleared propagates. The caller only reaches this
      // callback after enforceConfirmation approved it, so re-deriving the requirement here
      // discards a decision the user already made, at a layer they cannot act on, and no
      // gated skill could ever reach a gated callee. With nothing approved the gate stands.
      const needsApproval = callee.confirmBeforeSend === true || callee.manifest?.confirmBeforeSend === true;
      const inheritedApproval = this.currentExecutionApproved;
      if (needsApproval && input.dryRun !== true && !inheritedApproval) {
        return {
          success: false,
          error: `Nested execution requires confirmation for ${callee.id}; run it directly or pass dryRun.`,
        };
      }
      // Carry the approval into the callee so its own enforceConfirmation admits it.
      const calleeInput = inheritedApproval && input.confirmation !== true
        ? { ...input, confirmation: true }
        : input;

      // A declared handoff contract projects what the caller passes across the
      // assistant boundary (OD-35 D5): keys the contract does not list stay on
      // the caller's side. The executor's control keys (`dryRun`,
      // `confirmation`) are not the caller's payload to promise, so they are
      // re-attached after projection — a contract may not silently strip the
      // gate decision the caller already cleared. No contract crosses whole.
      const calleeOwner = this.assistantOwnerOf(callee);
      const handoff = projectHandoff(this.currentExecutionAssistantId ?? calleeOwner, calleeOwner, calleeInput);
      const projectedInput = (handoff.payload !== null && typeof handoff.payload === 'object' && !Array.isArray(handoff.payload)
        ? handoff.payload
        : calleeInput) as Record<string, unknown>;
      const finalCalleeInput = handoff.projected
        ? { ...projectedInput, ...(calleeInput.dryRun !== undefined ? { dryRun: calleeInput.dryRun } : {}), ...(calleeInput.confirmation !== undefined ? { confirmation: calleeInput.confirmation } : {}) }
        : calleeInput;

      // An event-fired run inherits the upstream user (OD-25 D1); a plain
      // delegation from a running Skill already runs in that Skill's context.
      const { input: calleeStrippedInput, userId } = this.liftUserMarker(finalCalleeInput);

      this.nestedExecutionDepth++;
      try {
        const result = await this.executeOrRequestCredentials(
          callee,
          calleeStrippedInput,
          undefined,
          userId ? { context: { userId } } : undefined,
        );
        if (this.isCredentialRequiredError(result)) {
          return { success: false, error: `Credentials required for nested tool: ${callee.name}` };
        }
        const execResult = result as ToolExecution;
        if (execResult.status === 'completed') {
          const output = execResult.output;
          if (output && typeof output.output === 'string') {
            try {
              const parsed = JSON.parse(output.output);
              if (parsed && typeof parsed === 'object') {
                return parsed as Record<string, unknown>;
              }
            } catch {
              // leave as-is if not JSON
            }
          }
          return normalizeNestedPayload(output);
        }
        if (execResult.status === 'failed') {
          return { success: false, error: execResult.error || 'Nested tool execution failed' };
        }
        return { success: false, error: `Nested tool execution returned unexpected status: ${execResult.status}` };
      } catch (error) {
        if (this.isCredentialRequiredError(error)) {
          return { success: false, error: `Credentials required for nested tool: ${callee.name}` };
        }
        if (error instanceof ConfirmationRequiredError) {
          return { success: false, error: `Confirmation required for nested tool: ${callee.name}` };
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        return { success: false, error: `Nested tool execution failed: ${errorMessage}` };
      } finally {
        this.nestedExecutionDepth--;
        this.pendingCredentialOverrides.delete(callee.id);
      }
    };
  }

  private resolveNestedTool(toolId: string): Tool | undefined {
    if (!this.toolRegistry) return undefined;
    const direct = this.toolRegistry.get(toolId);
    if (direct) return direct;
    for (const tool of this.toolRegistry.values()) {
      if (tool.name === toolId) return tool;
    }
    return undefined;
  }

  /**
   * Build a runtime-visible workflow snapshot for an execution.
   * Includes assistant/workflow identity, active product object, current stage,
   * available/next actions, workflow state, and next step.
   */
  buildRuntimeWorkflow(params: {
    executionId: string;
    workflow: AssistantWorkflow;
    workspaceId?: string;
    assistantId?: string;
    context?: Record<string, unknown>;
    lastResultId?: string;
  }): RuntimeWorkflow {
    const { executionId, workflow, workspaceId, assistantId, context, lastResultId } = params;
    const execState = this.getWorkflowState(executionId);
    const workflowState: WorkflowState = execState || 'analysis';
    const execContext = this.executionContexts.get(executionId) || { workspaceId, assistantId, context };
    const effectiveContext = execContext.context || context || {};
    const skills: RuntimeWorkflowAction[] = workflow.skills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      type: skill.type,
      confirmBeforeSend: skill.confirmBeforeSend,
      isSkill: skill.isSkill,
      available: true,
    }));

    const allowedTransitions = this.stateTransitions[workflowState] || [];
    const nextActions = this.deriveNextActions(workflow, workflowState);
    const nextStep = this.deriveNextStep(workflow, workflowState, allowedTransitions);

    return {
      executionId,
      workspaceId: execContext.workspaceId || workspaceId,
      assistantId: execContext.assistantId || assistantId,
      assistant: workflow.assistant,
      productObject: workflow.productObject,
      flow: workflow.flow,
      skills,
      workflowState,
      nextActions,
      allowedTransitions,
      stateHistory: [],
      approvalHistory: [],
      executionHistory: [],
      lastResultId: execContext.workspaceId ? undefined : lastResultId,
      context: { assistant: workflow.assistant, productObject: workflow.productObject, ...effectiveContext },
      nextStep,
      generatedAt: new Date().toISOString(),
    };
  }

  private deriveNextActions(workflow: AssistantWorkflow, workflowState: WorkflowState): string[] {
    const actions: string[] = [];
    for (const skill of workflow.skills) {
      actions.push(skill.name);
    }
    if (workflowState !== 'executed' && workflowState !== 'rejected') {
      actions.push(`transition:${workflowState}`);
    }
    return actions;
  }

  private deriveNextStep(workflow: AssistantWorkflow, workflowState: WorkflowState, allowedTransitions: WorkflowState[]): string | undefined {
    if (workflowState === 'executed') {
      return `Workflow complete for ${workflow.assistant}. Review results and close out.`;
    }
    if (workflowState === 'rejected') {
      return `Workflow rejected for ${workflow.assistant}. Resume from a prior revision to retry.`;
    }
    if (workflow.skills.length > 0) {
      return `Choose a skill for ${workflow.assistant}: ${workflow.skills.map((s) => s.name).join(', ')}`;
    }
    if (allowedTransitions.length > 0) {
      return `Advance workflow state from '${workflowState}' to one of: ${allowedTransitions.join(', ')}`;
    }
    return undefined;
  }

  getExecutionStates(): Map<string, WorkflowState> {
    return new Map(this.executionStates);
  }

  clearExecutionState(executionId: string): boolean {
    return this.executionStates.delete(executionId) && this.executionContexts.delete(executionId);
  }
}