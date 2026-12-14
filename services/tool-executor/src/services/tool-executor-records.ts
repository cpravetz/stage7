import logger from '../utils/logger';
import type { Tool, ExecutionRecord, ExecutionReconciliation, ToolExecution } from '../types';
import { sideEffectClassOf } from '../adk/contracts';
import { httpRequest, interServiceTimeoutMs } from '@stage7/shared';
import { recordRunTrace } from './RunTrace';
import { reconciliationProvider, type ReconciliationProvider } from './ExecutorBindings';
import { createExecutionRecordStore, type ExecutionRecordStore } from './ExecutionRecordStore';
import type { ToolExecutorConfig } from './tool-executor-config';
import { normalizeExecutionId } from './tool-executor-config';
import type { ExistingExecutionResolution } from './tool-executor-types';

/** The slice of ToolExecutorConfig these record helpers read/write. */
interface RecordsDeps {
  executionRecordStore: ExecutionRecordStore;
  pendingCredentialRequests: ToolExecutorConfig['pendingCredentialRequests'];
  handlerReachedExecutions: Set<string>;
  toolRegistry: Map<string, Tool> | null;
}

// Config-less overloads (spec signatures without a config argument) fall back
// to a lazily created module-default store/pending map, mirroring
// capabilityBudgetRefusal in tool-executor-config.ts.
let defaultExecutionRecordStore: ExecutionRecordStore | undefined;
const defaultPendingCredentialRequests: ToolExecutorConfig['pendingCredentialRequests'] = new Map();
const defaultHandlerReachedExecutions = new Set<string>();

function isRecordsConfig(value: unknown): value is ToolExecutorConfig {
  return typeof value === 'object' && value !== null
    && 'executionRecordStore' in value && 'pendingCredentialRequests' in value && 'handlerReachedExecutions' in value;
}

function depsFrom(config?: ToolExecutorConfig): RecordsDeps {
  if (config) {
    return {
      executionRecordStore: config.executionRecordStore,
      pendingCredentialRequests: config.pendingCredentialRequests,
      handlerReachedExecutions: config.handlerReachedExecutions,
      toolRegistry: config.toolRegistry,
    };
  }
  if (!defaultExecutionRecordStore) defaultExecutionRecordStore = createExecutionRecordStore();
  return {
    executionRecordStore: defaultExecutionRecordStore,
    pendingCredentialRequests: defaultPendingCredentialRequests,
    handlerReachedExecutions: defaultHandlerReachedExecutions,
    toolRegistry: null,
  };
}

/** Same direct-then-name resolution as resolveNestedTool (tool-executor-nested). */
function resolveTool(deps: RecordsDeps, toolId: string): Tool | undefined {
  if (!deps.toolRegistry) return undefined;
  const direct = deps.toolRegistry.get(toolId);
  if (direct) return direct;
  for (const tool of deps.toolRegistry.values()) {
    if (tool.name === toolId) return tool;
  }
  return undefined;
}

/** Stamp a terminal duplicate with the shared reconciliation marker. */
export function withDuplicateReconciliation(record: ExecutionRecord, executionId: string): ExecutionRecord {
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

export function loadExecutionRecord(config: ToolExecutorConfig, executionId: string): Promise<ExecutionRecord | null>;
export function loadExecutionRecord(executionId: string): Promise<ExecutionRecord | null>;
export async function loadExecutionRecord(
  configOrExecutionId: ToolExecutorConfig | string,
  maybeExecutionId?: string,
): Promise<ExecutionRecord | null> {
  const config = isRecordsConfig(configOrExecutionId) ? configOrExecutionId : undefined;
  const executionId = config ? (maybeExecutionId as string) : (configOrExecutionId as string);
  const { executionRecordStore } = depsFrom(config);
  try { return await executionRecordStore.get(executionId); } catch (err) {
    logger.warn({ executionId, err: err instanceof Error ? err.message : String(err) }, 'Execution record load failed');
    return null;
  }
}

export function saveExecutionRecord(config: ToolExecutorConfig, record: ExecutionRecord): Promise<void>;
export function saveExecutionRecord(record: ExecutionRecord): Promise<void>;
export async function saveExecutionRecord(
  configOrRecord: ToolExecutorConfig | ExecutionRecord,
  maybeRecord?: ExecutionRecord,
): Promise<void> {
  const config = isRecordsConfig(configOrRecord) ? configOrRecord : undefined;
  const record = (config ? maybeRecord : configOrRecord) as ExecutionRecord;
  const deps = depsFrom(config);
  // Once a handler has been reached, the marker must survive every later save
  // of the same execution id (OD-35 D7): terminal saves spread the result
  // object over the record, and that object carries no marker of its own.
  const stamped = deps.handlerReachedExecutions.has(record.executionId)
    ? { ...record, metadata: { ...(record.metadata || {}), handlerReached: true } }
    : record;
  try {
    await deps.executionRecordStore.save({ ...stamped, updatedAt: new Date(), version: (record.version || 0) + 1 });
  } catch (err) {
    logger.warn({ executionId: record.executionId, err: err instanceof Error ? err.message : String(err) }, 'Execution record save failed');
  }
}

export function executionFromRecord(record: ExecutionRecord): ToolExecution {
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

export function mergeExecutionReconciliation(output: unknown, reconciliation?: ExecutionReconciliation): unknown {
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

function restorePendingCredentialRequestWithDeps(deps: RecordsDeps, record: ExecutionRecord): void {
  if (!record.pendingCredentialRequest) return;
  if (deps.pendingCredentialRequests.has(record.executionId)) return;
  const tool = resolveTool(deps, record.toolId) || ({ id: record.toolId, name: record.toolName || record.toolId } as Tool);
  deps.pendingCredentialRequests.set(record.executionId, {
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

export function restorePendingCredentialRequest(config: ToolExecutorConfig, record: ExecutionRecord): void;
export function restorePendingCredentialRequest(record: ExecutionRecord): void;
export function restorePendingCredentialRequest(
  configOrRecord: ToolExecutorConfig | ExecutionRecord,
  maybeRecord?: ExecutionRecord,
): void {
  const config = isRecordsConfig(configOrRecord) ? configOrRecord : undefined;
  const record = (config ? maybeRecord : configOrRecord) as ExecutionRecord;
  restorePendingCredentialRequestWithDeps(depsFrom(config), record);
}

export function getExecutionRecord(config: ToolExecutorConfig, executionId: string): Promise<ExecutionRecord | null>;
export function getExecutionRecord(executionId: string): Promise<ExecutionRecord | null>;
export async function getExecutionRecord(
  configOrExecutionId: ToolExecutorConfig | string,
  maybeExecutionId?: string,
): Promise<ExecutionRecord | null> {
  const config = isRecordsConfig(configOrExecutionId) ? configOrExecutionId : undefined;
  const deps = depsFrom(config);
  const requestedId = config ? (maybeExecutionId as string) : (configOrExecutionId as string);
  const key = normalizeExecutionId(requestedId) || requestedId;
  const stored = config ? await loadExecutionRecord(config, key) : await loadExecutionRecord(key);
  if (stored) {
    if (stored.status === 'pending_credentials' && stored.pendingCredentialRequest) {
      restorePendingCredentialRequestWithDeps(deps, stored);
    }
    return stored;
  }
  const pending = deps.pendingCredentialRequests.get(key);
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

export function providerCapability(tool: Tool): ReconciliationProvider;
export function providerCapability(config: ToolExecutorConfig, tool: Tool): ReconciliationProvider;
export function providerCapability(configOrTool: ToolExecutorConfig | Tool, maybeTool?: Tool): ReconciliationProvider {
  const tool = (maybeTool ?? configOrTool) as Tool;
  return reconciliationProvider(tool.manifest);
}

export function reconcileExternalExecution(
  tool: Tool,
  input: Record<string, unknown>,
  idempotencyKey: string,
  prior?: ExecutionRecord | null,
): Promise<ExecutionReconciliation | null>;
export function reconcileExternalExecution(
  config: ToolExecutorConfig,
  tool: Tool,
  input: Record<string, unknown>,
  idempotencyKey: string,
  prior?: ExecutionRecord | null,
): Promise<ExecutionReconciliation | null>;
export async function reconcileExternalExecution(
  ...args: [Tool, Record<string, unknown>, string, (ExecutionRecord | null)?]
    | [ToolExecutorConfig, Tool, Record<string, unknown>, string, (ExecutionRecord | null)?]
): Promise<ExecutionReconciliation | null> {
  const rest = isRecordsConfig(args[0]) ? args.slice(1) : args;
  const [tool, input, idempotencyKey, prior] = rest as [Tool, Record<string, unknown>, string, (ExecutionRecord | null) | undefined];
  const capability = providerCapability(tool);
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
        const res = await httpRequest(lookupUrl, { method: 'GET', headers: { 'Accept': 'application/json' }, timeoutMs: interServiceTimeoutMs() });
        const text = await res.text().catch(() => '');
        let body: unknown = text;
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

/**
 * Receipt gate for re-attempts (OD-35 D7): a receipt recording that the
 * handler was reached means the side effect may already have happened, so an
 * `external-side-effect` Skill is never re-attempted on that execution id —
 * the caller gets the stored record back, stamped as receipt-blocked. `read`
 * and `idempotent-write` Skills may be re-attempted freely.
 */
export function receiptBlocksReattempt(tool: Tool, executionId: string, prior: ExecutionRecord | null): ExecutionRecord | null;
export function receiptBlocksReattempt(config: ToolExecutorConfig, tool: Tool, executionId: string, prior: ExecutionRecord | null): ExecutionRecord | null;
export function receiptBlocksReattempt(
  ...args: [Tool, string, ExecutionRecord | null] | [ToolExecutorConfig, Tool, string, ExecutionRecord | null]
): ExecutionRecord | null {
  const rest = isRecordsConfig(args[0]) ? args.slice(1) : args;
  const [tool, executionId, prior] = rest as [Tool, string, ExecutionRecord | null];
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
 * Classify a repeated idempotent execution request. Retained alongside the
 * record helpers above because tool-executor-core.ts drives execute() off it.
 */
export async function resolveExistingExecution(
  config: ToolExecutorConfig,
  executionId: string,
  resumePending: unknown,
): Promise<ExistingExecutionResolution> {
  const existing = await loadExecutionRecord(config, executionId);
  if (!existing) return { kind: 'fresh', prior: null };
  if (existing.status === 'in_progress' && !resumePending) return { kind: 'in_progress', record: existing };
  if (existing.status === 'completed' || existing.status === 'failed') return { kind: 'duplicate', record: existing };
  if (existing.status === 'pending_credentials' && existing.pendingCredentialRequest) {
    return { kind: 'pending_credentials', record: existing, request: existing.pendingCredentialRequest };
  }
  return { kind: 'fresh', prior: existing };
}

export type { ExistingExecutionResolution } from './tool-executor-types';
