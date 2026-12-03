import type { AgentExecutionPolicy } from '../../types'

// ---------------------------------------------------------------------------
// Public API types (re-exported from ../AgentExecutor)
// ---------------------------------------------------------------------------

export interface AgentDelegateRequest {
  goal: string
  role?: string
  systemPrompt?: string
}

export interface AgentExecutorOptions {
  brainUrl?: string
  toolExecutorUrl?: string
  fetcher?: typeof fetch
  maxIterations?: number
  maxDelegationDepth?: number
  brainRequestTimeoutMs?: number
}

export interface AgentExecutionContext {
  missionId: string
  delegationDepth: number
  /** Explicit spend attribution, winning over the agent's metadata createdBy. */
  userId?: string
  missionGoal?: string
  taskObjective?: string
  executionPolicy?: AgentExecutionPolicy
  retryGuidance?: string
  delegate?: (request: AgentDelegateRequest) => Promise<unknown>
  resumeCheckpoint?: AgentExecutionCheckpoint
  saveCheckpoint?: (checkpoint: AgentExecutionCheckpoint) => Promise<void>
  /** Context inherited from external/untrusted sources; retries tighten approval. */
  tainted?: boolean
  taintReasons?: string[]
}

export type AgentActionOutcome = 'success' | 'failure' | 'denied' | 'question_asked' | 'permission_required'

export interface AgentActionReceipt {
  toolId: string
  isError: boolean
  content: string
  outcome: AgentActionOutcome
  actionKey?: string
  executionId?: string
  operation?: string
  providerRequestId?: string
  outcomeKnown?: boolean
  binding?: Record<string, unknown>
  reconciliation?: Record<string, unknown>
  effectId?: string
  effectStatus?: 'claimed' | 'completed' | 'uncertain' | 'approval_pending'
  canonicalArgs?: Record<string, unknown>
  fallbackForToolId?: string
  resolvedToolId?: string
  [key: string]: unknown
}

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface AgentExecutionCheckpoint {
  version: 1 | 2 | 3
  history: ChatMessage[]
  tokensUsed: number
  toolCalls: number
  brainCalls: number
  completionTokensReserved: number
  delegations: number
  lastAction: string
  repeatedActionCount: number
  actionReceipts?: AgentActionReceipt[]
  pendingAction?: string
  finalOutput?: string
  incompleteReason?: string
  lastRequestId?: string
  tainted?: boolean
  taintReasons?: string[]
  effectLedger?: EffectLedgerEntry[]
  pendingActionRequest?: { tool: string; args: Record<string, unknown>; effectId: string }
  runMetrics?: AgentRunMetrics
}

export interface EffectLedgerEntry {
  effectId: string
  actionKey: string
  executionId: string
  toolId: string
  canonicalArgs: Record<string, unknown>
  status: 'claimed' | 'completed' | 'uncertain' | 'approval_pending'
  outcomeKnown?: boolean
  updatedAt: string
}

export interface AgentRunMetrics {
  startedAtMs: number
  completedAtMs?: number
  wallMs?: number
  brainCalls: number
  toolCalls: number
  delegations: number
  retries: number
  pauses: number
  stalledTurns: number
  uncertainEffects: number
}

export interface AgentExecutionResult {
  output: string
  incompleteReason?: string
  tokensUsed: number
  toolCalls: number
  brainCalls: number
  completionTokensReserved: number
  actionReceipts: AgentActionReceipt[]
  requestId?: string
  reasoning?: string
  tainted?: boolean
  taintReasons?: string[]
  runMetrics?: AgentRunMetrics
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

export interface ToolDescriptor {
  id: string
  name: string
  description: string
  type: string
  isSkill?: boolean
  manifest?: Record<string, unknown>
  inputSchema?: Record<string, unknown>
  configSchema?: Record<string, unknown>
  outputSchema?: Record<string, unknown>
}

export interface ToolCatalogResponse {
  tools?: ToolDescriptor[]
}

export interface BrainResponse {
  content?: string
  tokensUsed?: number
  requestId?: string
  reasoning?: string
}

/** One non-empty Brain reply, as seen by the turn steps. */
export interface BrainReply {
  completion: BrainResponse
  /** Trimmed, non-empty content. */
  content: string
  reasoning: string | undefined
}

export interface BrainErrorResponse {
  error?: string
  details?: { code?: unknown }
}

export interface ToolExecutionResponse {
  status?: string
  output?: unknown
  error?: string
  outcomeKnown?: boolean
  reconciliation?: Record<string, unknown>
  request?: {
    executionId?: string
    toolId?: string
    toolName?: string
    operation?: string
    providerRequestId?: string
    binding?: Record<string, unknown>
    missingCredentials?: Array<{
      key?: string
      label?: string
      source?: { vaultSecretId?: string; envVar?: string; configKey?: string }
    }>
  }
}

export interface PluginGenerationResponse {
  success?: boolean
  error?: string
  tool?: ToolDescriptor
}

export interface RequiredAction {
  toolId: string
  outcome: AgentActionOutcome
  operation?: string
  operations?: string[]
  recipient?: string
  recipients?: string[]
  message?: string
  subject?: string
  body?: string
  binding?: Record<string, unknown>
  [key: string]: unknown
}

/** A single `{"tool": ..., "args": {...}}` action proposed by the Brain. */
export interface AgentAction {
  tool: string
  args: Record<string, unknown>
}

/**
 * The tool-executor's own verdict on a failure, when it supplied one.
 *
 * The executor is the plugin's client: it saw the provider's response and knows
 * whether the failure is a credential problem, a malformed request it can heal,
 * or a provider rule. That verdict is more reliable than re-deriving a category
 * from the error TEXT here, so when present it takes precedence.
 */
export interface ExecutorFailureClassification {
  category?: string
  owner?: 'self' | 'agent' | 'user' | 'provider' | 'none'
  remediation?: string
  retryable?: boolean
  codeHealable?: boolean
  statusCode?: number
}

/** The normalised outcome of running one action. */
export interface ToolResult {
  isError: boolean
  content: string
  outcome?: AgentActionOutcome
  executionId?: string
  operation?: string
  providerRequestId?: string
  outcomeKnown?: boolean
  binding?: Record<string, unknown>
  reconciliation?: Record<string, unknown>
  resolvedToolId?: string
  /** The executor's structured failure verdict, when the failure came from a tool run. */
  classified?: ExecutorFailureClassification
}
