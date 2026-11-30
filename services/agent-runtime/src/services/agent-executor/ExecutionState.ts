import { compactCheckpointForStorage } from './checkpoint'
import { CREATE_TOOL_ACTION } from './constants'
import { classifyFailure, FAILURE_CODES, isConfigurationFailure, type ClassifiedFailure } from './toolFailures'
import type {
  AgentActionReceipt,
  AgentExecutionCheckpoint,
  AgentExecutionResult,
  ChatMessage,
  EffectLedgerEntry,
  AgentRunMetrics,
} from './types'

export interface ExecutionStateInit {
  /** The initial conversation (the task prompt, or a resumed checkpoint's history). */
  history: ChatMessage[]
  checkpoint?: AgentExecutionCheckpoint
  /** Receipts recorded by earlier attempts at this task. */
  priorActionReceipts: AgentActionReceipt[]
  /** Persists a checkpoint; absent when the host does not support resuming. */
  persist?: (checkpoint: AgentExecutionCheckpoint) => Promise<void>
}

/**
 * Everything that changes while an agent works on one task: the conversation,
 * budgets spent, receipts earned, and bookkeeping used to detect loops.
 * It is also the unit that is checkpointed and resumed.
 */
export class ExecutionState {
  history: ChatMessage[]
  tokensUsed: number
  toolCalls: number
  brainCalls: number
  completionTokensReserved: number
  delegations: number
  lastAction: string
  repeatedActionCount: number
  finalOutput: string | undefined
  incompleteReason: string | undefined
  lastRequestId: string | undefined

  readonly actionReceipts: AgentActionReceipt[]
  readonly priorActionReceipts: AgentActionReceipt[]
  /** Action keys that already have a persisted result from before an interruption. */
  readonly priorActionKeys: Set<string>
  /** resolved (generated) tool id -> the failing tool id it stands in for. */
  readonly fallbackToolIds: Map<string, string>
  /** tool id -> the configuration failure it hit; such tools are never retried. */
  readonly configurationFailures = new Map<string, string>()

  modelSelectionRetries = 0
  previousRemainingModelCount: number | undefined
  artifactCorrectionAttempts = 0
  tainted: boolean
  taintReasons: string[]
  semanticRepeatedActionCount = 0
  lastSemanticAction = ''
  readonly effectLedger = new Map<string, EffectLedgerEntry>()
  readonly runMetrics: AgentRunMetrics
  pendingActionRequest?: AgentExecutionCheckpoint['pendingActionRequest']

  /** Most recent classified failure, if any, for downstream adaptation decisions. */
  lastClassifiedFailure: ClassifiedFailure | undefined

  private readonly persist?: (checkpoint: AgentExecutionCheckpoint) => Promise<void>

  constructor({ history, checkpoint, priorActionReceipts, persist }: ExecutionStateInit) {
    this.persist = persist
    this.history = history
    this.tokensUsed = checkpoint?.tokensUsed || 0
    this.toolCalls = checkpoint?.toolCalls || 0
    this.brainCalls = checkpoint?.brainCalls || 0
    this.completionTokensReserved = checkpoint?.completionTokensReserved || 0
    this.delegations = checkpoint?.delegations || 0
    this.lastAction = checkpoint?.lastAction || ''
    this.repeatedActionCount = checkpoint?.repeatedActionCount || 0
    this.finalOutput = checkpoint?.finalOutput
    this.incompleteReason = checkpoint?.incompleteReason
    this.lastRequestId = checkpoint?.lastRequestId
    this.tainted = checkpoint?.tainted || false
    this.taintReasons = [...(checkpoint?.taintReasons || [])]
    this.runMetrics = checkpoint?.runMetrics ? { ...checkpoint.runMetrics } : {
      startedAtMs: Date.now(),
      brainCalls: checkpoint?.brainCalls || 0,
      toolCalls: checkpoint?.toolCalls || 0,
      delegations: checkpoint?.delegations || 0,
      retries: 0,
      pauses: 0,
      stalledTurns: 0,
      uncertainEffects: 0,
    }
    for (const entry of checkpoint?.effectLedger || []) this.effectLedger.set(entry.effectId, entry)

    this.priorActionReceipts = priorActionReceipts
    this.priorActionKeys = new Set(
      priorActionReceipts.flatMap((receipt) => receipt.actionKey ? [receipt.actionKey] : []),
    )
    this.actionReceipts = [...(checkpoint?.actionReceipts || []), ...priorActionReceipts]
    this.fallbackToolIds = new Map(
      this.actionReceipts.flatMap((receipt) => receipt.toolId === CREATE_TOOL_ACTION
        && receipt.fallbackForToolId
        && receipt.resolvedToolId
        ? [[receipt.resolvedToolId, receipt.fallbackForToolId] as [string, string]]
        : []),
    )
    for (const receipt of this.actionReceipts) {
      if (receipt.outcome === 'failure' && receipt.outcomeKnown !== false
        && classifyFailure(receipt.content).code !== FAILURE_CODES.OUTCOME_UNKNOWN && isConfigurationFailure(receipt.content)) {
        this.configurationFailures.set(receipt.toolId, receipt.content)
      }
    }
  }

  /** Records a classified failure for downstream recovery decisions. */
  recordFailure(classified: ClassifiedFailure): void {
    this.lastClassifiedFailure = classified
  }

  markTainted(reason: string): void {
    if (!this.tainted) this.tainted = true
    if (!this.taintReasons.includes(reason)) this.taintReasons.push(reason)
  }

  claimEffect(input: {
    effectId: string
    actionKey: string
    executionId: string
    toolId: string
    canonicalArgs: Record<string, unknown>
  }): EffectLedgerEntry {
    const entry: EffectLedgerEntry = {
      ...input,
      status: 'claimed',
      updatedAt: new Date().toISOString(),
    }
    this.effectLedger.set(input.effectId, entry)
    return entry
  }

  settleEffect(effectId: string, status: 'completed' | 'uncertain' | 'approval_pending', outcomeKnown?: boolean): void {
    const previous = this.effectLedger.get(effectId)
    if (!previous) return
    const next: EffectLedgerEntry = {
      ...previous,
      status,
      ...(typeof outcomeKnown === 'boolean' ? { outcomeKnown } : {}),
      updatedAt: new Date().toISOString(),
    }
    this.effectLedger.set(effectId, next)
    if (status === 'uncertain') this.runMetrics.uncertainEffects++
  }

  /** Adds a message from the runtime (feedback, correction, result) to the conversation. */
  tell(content: string): void {
    this.history.push({ role: 'user', content })
  }

  /** Saves progress so the task can be resumed. A no-op when the host does not persist checkpoints. */
  async save(pendingAction?: string): Promise<void> {
    if (!this.persist) return
    const next: AgentExecutionCheckpoint = {
      version: 3,
      history: this.history,
      tokensUsed: this.tokensUsed,
      toolCalls: this.toolCalls,
      brainCalls: this.brainCalls,
      completionTokensReserved: this.completionTokensReserved,
      delegations: this.delegations,
      lastAction: this.lastAction,
      repeatedActionCount: this.repeatedActionCount,
      actionReceipts: this.actionReceipts,
      lastRequestId: this.lastRequestId,
      tainted: this.tainted,
      ...(this.taintReasons.length ? { taintReasons: this.taintReasons } : {}),
      effectLedger: [...this.effectLedger.values()],
      ...(this.pendingActionRequest ? { pendingActionRequest: this.pendingActionRequest } : {}),
      runMetrics: {
        ...this.runMetrics,
        brainCalls: this.brainCalls,
        toolCalls: this.toolCalls,
        delegations: this.delegations,
      },
      ...(pendingAction ? { pendingAction } : {}),
      ...(this.finalOutput !== undefined ? { finalOutput: this.finalOutput } : {}),
      ...(this.incompleteReason !== undefined ? { incompleteReason: this.incompleteReason } : {}),
    }
    await this.persist(compactCheckpointForStorage(next))
  }

  /** Builds the value `execute` resolves with, snapshotting the current counters. */
  result(
    output: string,
    extra: Pick<Partial<AgentExecutionResult>, 'incompleteReason' | 'reasoning'> = {},
  ): AgentExecutionResult {
    return {
      output,
      ...extra,
      tokensUsed: this.tokensUsed,
      toolCalls: this.toolCalls,
      brainCalls: this.brainCalls,
      completionTokensReserved: this.completionTokensReserved,
      actionReceipts: this.actionReceipts,
      requestId: this.lastRequestId,
      tainted: this.tainted,
      ...(this.taintReasons.length ? { taintReasons: this.taintReasons } : {}),
      runMetrics: {
        ...this.runMetrics,
        completedAtMs: Date.now(),
        wallMs: Date.now() - this.runMetrics.startedAtMs,
        brainCalls: this.brainCalls,
        toolCalls: this.toolCalls,
        delegations: this.delegations,
      },
    }
  }
}
