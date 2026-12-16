import { DELEGATE_ACTION, MAX_AGENT_CHECKPOINT_BYTES } from './constants'
import { parseAction, parseLeadingAction } from './actionParser'
import { compactReceiptForPersistence, parseActionReceipts } from './receipts'
import type { AgentExecutionCheckpoint } from './types'
import { asRecord } from './util'

const isCount = (candidate: unknown): candidate is number =>
  typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0

interface CheckpointHeader {
  version: 1 | 2 | 3
  history: unknown[]
  tokensUsed: number
  toolCalls: number
  brainCalls: number
  completionTokensReserved: number
  delegations: number
  repeatedActionCount: number
  lastAction: string
  actionReceipts?: unknown
  pendingAction?: unknown
  finalOutput?: unknown
  incompleteReason?: unknown
  lastRequestId?: unknown
  tainted?: unknown
  taintReasons?: unknown
  effectLedger?: unknown
  pendingActionRequest?: unknown
  runMetrics?: unknown
  [key: string]: unknown
}

/** Validates the checkpoint header (version, counters, lastAction). */
function assertCheckpointHeader(checkpoint: Record<string, unknown> | undefined): asserts checkpoint is CheckpointHeader {
  if (
    (checkpoint?.version !== 1 && checkpoint?.version !== 2 && checkpoint?.version !== 3)
    || !Array.isArray(checkpoint.history)
    || !isCount(checkpoint.tokensUsed)
    || !isCount(checkpoint.toolCalls)
    || !isCount(checkpoint.brainCalls)
    || !isCount(checkpoint.completionTokensReserved)
    || !isCount(checkpoint.delegations)
    || !isCount(checkpoint.repeatedActionCount)
    || typeof checkpoint.lastAction !== 'string'
  ) {
    throw new Error('The saved progress for this task is not supported or could not be read')
  }
}

/** Validates and normalizes the persisted conversation history. */
function parseCheckpointHistory(raw: unknown[]): AgentExecutionCheckpoint['history'] {
  return raw.map((message) => {
    const item = asRecord(message)
    const role = item?.role
    const content = item?.content
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') {
      throw new Error('The saved progress for this task includes an invalid conversation entry')
    }
    return { role, content }
  })
}

/** Validates the optional string fields of a checkpoint. */
function assertOptionalStrings(checkpoint: Record<string, unknown>): void {
  if (checkpoint.pendingAction !== undefined && typeof checkpoint.pendingAction !== 'string') {
    throw new Error('The saved progress for this task includes an invalid pending action')
  }
  if (checkpoint.finalOutput !== undefined && typeof checkpoint.finalOutput !== 'string') {
    throw new Error('The saved progress for this task includes an invalid final result')
  }
  if (checkpoint.incompleteReason !== undefined && typeof checkpoint.incompleteReason !== 'string') {
    throw new Error('The saved progress for this task includes an invalid incomplete reason')
  }
}

export function parseAgentExecutionCheckpoint(value: unknown): AgentExecutionCheckpoint | undefined {
  if (value === undefined || value === null) return undefined
  const checkpoint = asRecord(value)
  assertCheckpointHeader(checkpoint)
  const history = parseCheckpointHistory(checkpoint.history)
  assertOptionalStrings(checkpoint)

  return {
    version: checkpoint.version,
    history,
    tokensUsed: checkpoint.tokensUsed,
    toolCalls: checkpoint.toolCalls,
    brainCalls: checkpoint.brainCalls,
    completionTokensReserved: checkpoint.completionTokensReserved,
    delegations: checkpoint.delegations,
    lastAction: checkpoint.lastAction,
    repeatedActionCount: checkpoint.repeatedActionCount,
    actionReceipts: parseActionReceipts(checkpoint.actionReceipts),
    ...(typeof checkpoint.pendingAction === 'string' ? { pendingAction: checkpoint.pendingAction } : {}),
    ...(typeof checkpoint.finalOutput === 'string' ? { finalOutput: checkpoint.finalOutput } : {}),
    ...(typeof checkpoint.incompleteReason === 'string' ? { incompleteReason: checkpoint.incompleteReason } : {}),
    ...(typeof checkpoint.lastRequestId === 'string' ? { lastRequestId: checkpoint.lastRequestId } : {}),
    ...(typeof checkpoint.tainted === 'boolean' ? { tainted: checkpoint.tainted } : {}),
    ...(Array.isArray(checkpoint.taintReasons) ? { taintReasons: checkpoint.taintReasons.filter((reason: unknown) => typeof reason === 'string') } : {}),
    ...(Array.isArray(checkpoint.effectLedger) ? { effectLedger: parseEffectLedger(checkpoint.effectLedger) } : {}),
    ...(isPendingActionRequest(checkpoint.pendingActionRequest) ? { pendingActionRequest: checkpoint.pendingActionRequest } : {}),
    ...(isRunMetrics(checkpoint.runMetrics) ? { runMetrics: checkpoint.runMetrics } : {}),
  }
}

function isPendingActionRequest(value: unknown): value is AgentExecutionCheckpoint['pendingActionRequest'] {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.tool === 'string'
    && !!candidate.args && typeof candidate.args === 'object' && !Array.isArray(candidate.args)
    && typeof candidate.effectId === 'string'
}

function isRunMetrics(value: unknown): value is NonNullable<AgentExecutionCheckpoint['runMetrics']> {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.startedAtMs === 'number'
    && typeof candidate.brainCalls === 'number'
    && typeof candidate.toolCalls === 'number'
    && typeof candidate.delegations === 'number'
    && typeof candidate.retries === 'number'
    && typeof candidate.pauses === 'number'
    && typeof candidate.stalledTurns === 'number'
    && typeof candidate.uncertainEffects === 'number'
}

function parseEffectLedger(value: unknown[]): AgentExecutionCheckpoint['effectLedger'] {
  const allowed = new Set(['claimed', 'completed', 'uncertain', 'approval_pending'])
  const entries = value.flatMap((candidate) => {
    if (!candidate || typeof candidate !== 'object') return []
    const entry = candidate as Record<string, unknown>
    if (
      typeof entry.effectId !== 'string'
      || typeof entry.actionKey !== 'string'
      || typeof entry.executionId !== 'string'
      || typeof entry.toolId !== 'string'
      || !entry.canonicalArgs || typeof entry.canonicalArgs !== 'object' || Array.isArray(entry.canonicalArgs)
      || typeof entry.status !== 'string'
      || !allowed.has(entry.status)
      || typeof entry.updatedAt !== 'string'
    ) return []
    return [{
      effectId: entry.effectId,
      actionKey: entry.actionKey,
      executionId: entry.executionId,
      toolId: entry.toolId,
      canonicalArgs: entry.canonicalArgs as Record<string, unknown>,
      status: entry.status as 'claimed' | 'completed' | 'uncertain' | 'approval_pending',
      ...(typeof entry.outcomeKnown === 'boolean' ? { outcomeKnown: entry.outcomeKnown } : {}),
      updatedAt: entry.updatedAt,
    }]
  })
  return entries
}

/** The action recorded as the last assistant turn of a checkpoint, if any. */
export function lastAssistantAction(checkpoint: AgentExecutionCheckpoint) {
  const lastMessage = checkpoint.history[checkpoint.history.length - 1]
  return lastMessage?.role === 'assistant'
    ? parseAction(lastMessage.content) || parseLeadingAction(lastMessage.content)
    : undefined
}

export function isResumableDelegationCheckpoint(value: unknown): boolean {
  const checkpoint = parseAgentExecutionCheckpoint(value)
  if ((checkpoint?.version !== 2 && checkpoint?.version !== 3) || !checkpoint.pendingAction) return false
  const action = lastAssistantAction(checkpoint)
  return action?.tool === DELEGATE_ACTION
    && checkpoint.pendingAction === `${action.tool}:${JSON.stringify(action.args)}`
}

/**
 * Shrinks a checkpoint to fit the storage limit: receipts are reduced to their
 * durable form, then the oldest middle turns are dropped (keeping the first user
 * prompt and the most recent turns). Throws if it still cannot fit.
 */
export function compactCheckpointForStorage(next: AgentExecutionCheckpoint): AgentExecutionCheckpoint {
  // Compact the persisted checkpoint when it grows large: keep the first user
  // prompt, the most recent turns, and all action receipts, dropping the
  // oldest middle turns. Receipts are reduced to their durable form first —
  // the full reconciliation/binding objects are transient runtime metadata
  // that only the active executor needs, and they were the vector that pushed
  // checkpoints past the storage limit across repeated failed task retries.
  let compactedReceipts = (next.actionReceipts ?? []).map(compactReceiptForPersistence)
  // Receipts are also a bloat vector: a large catalog dump (e.g. repeated
  // `__list_tools` results near the 4 KB receipt cap) multiplied across dozens
  // of tool calls can consume the whole budget on its own. Reserve at most half
  // of the limit for receipts, keeping the most recent ones that the executor
  // actually reads for dedupe and required-action evidence.
  const RECEIPTS_BUDGET = Math.floor(MAX_AGENT_CHECKPOINT_BYTES / 2)
  let receiptsSize = Buffer.byteLength(JSON.stringify(compactedReceipts), 'utf8')
  while (receiptsSize > RECEIPTS_BUDGET && compactedReceipts.length > 1) {
    compactedReceipts = compactedReceipts.slice(1)
    receiptsSize = Buffer.byteLength(JSON.stringify(compactedReceipts), 'utf8')
  }
  let checkpointHistory = next.history
  const receiptsBudget = receiptsSize
  const overhead = Buffer.byteLength(JSON.stringify({ ...next, history: [], actionReceipts: [] }), 'utf8')
  const historyBudget = Math.max(0, MAX_AGENT_CHECKPOINT_BYTES - receiptsBudget - overhead - 256)
  let currentSize = checkpointHistory.reduce((sum, m) => sum + Buffer.byteLength(m.content, 'utf8') + 12, 0)
  while (currentSize > historyBudget && checkpointHistory.length > 2) {
    const dropIndex = 1 + Math.floor((checkpointHistory.length - 2) / 2)
    const dropped = checkpointHistory[dropIndex]!
    currentSize -= Buffer.byteLength(dropped.content, 'utf8') + 12
    checkpointHistory = [checkpointHistory[0]!, ...checkpointHistory.slice(dropIndex + 1)]
  }
  // Last resort: if even the first prompt plus the final turn exceed the budget
  // (a very long first user message), truncate the retained turns instead of
  // failing the save outright.
  while (
    currentSize > historyBudget
    && checkpointHistory.some((message) => message.content.length > 512)
  ) {
    const longest = checkpointHistory.reduce((best, message, index) => (
      message.content.length > (checkpointHistory[best]?.content.length ?? 0) ? index : best
    ), 0)
    const message = checkpointHistory[longest]!
    const keep = Math.max(512, Math.floor(message.content.length / 2))
    currentSize -= Buffer.byteLength(message.content, 'utf8') - keep
    checkpointHistory = checkpointHistory.map((entry, index) => (
      index === longest ? { ...entry, content: `${entry.content.slice(0, keep)}\n[truncated to fit saved-progress limit]` } : entry
    ))
  }
  const compacted = { ...next, history: checkpointHistory, actionReceipts: compactedReceipts }
  const size = Buffer.byteLength(JSON.stringify(compacted), 'utf8')
  if (size > MAX_AGENT_CHECKPOINT_BYTES) {
    throw new Error(`The saved progress for this task became too large to store (${MAX_AGENT_CHECKPOINT_BYTES} bytes)`)
  }
  return compacted
}
