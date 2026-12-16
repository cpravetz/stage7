import {
  DEFAULT_AGENT_EXECUTION_POLICY,
  AgentExecutionPolicy,
} from '../../types'

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {}
}

export function isTransientServiceError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = (error.message || String(error)).toLowerCase()
  if (/(?:^|[^\d])(?:500|503|504)(?:[^\d]|$)/.test(message)) return true
  if (
    message.includes('econnrefused')
    || message.includes('enotfound')
    || message.includes('fetch failed')
    || message.includes('connection')
    || message.includes('unavailable')
    || message.includes('timeout')
  ) {
    return true
  }
  return false
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function readExecutionPolicy(value: unknown): AgentExecutionPolicy | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Agent execution policy must be an object')
  }
  const policy = {
    ...DEFAULT_AGENT_EXECUTION_POLICY,
    ...(value as Record<string, unknown>),
  }
  const keys: Array<keyof AgentExecutionPolicy> = [
    'maxBrainCalls',
    'maxActions',
    'maxCompletionTokens',
    'maxCompletionTokensPerCall',
    'maxDelegations',
  ]
  for (const key of keys) {
    const maximum = key === 'maxCompletionTokensPerCall' ? 8192 : DEFAULT_AGENT_EXECUTION_POLICY[key]
    const minimum = key === 'maxActions' || key === 'maxDelegations' ? 0 : 1
    const isUnlimited = policy[key] === Number.MAX_SAFE_INTEGER
    if (
      typeof policy[key] !== 'number'
      || !Number.isInteger(policy[key])
      || policy[key] < minimum
      || (!isUnlimited && policy[key] > maximum)
    ) {
      throw new Error(`Agent execution policy ${key} must be an integer between ${minimum} and ${maximum}, or ${Number.MAX_SAFE_INTEGER} for unlimited`)
    }
  }
  if (
    policy.maxCompletionTokensPerCall !== Number.MAX_SAFE_INTEGER
    && policy.maxCompletionTokens !== Number.MAX_SAFE_INTEGER
    && policy.maxCompletionTokensPerCall > policy.maxCompletionTokens
  ) {
    throw new Error('Agent execution policy maxCompletionTokensPerCall cannot exceed maxCompletionTokens')
  }
  return {
    maxBrainCalls: policy.maxBrainCalls as number,
    maxActions: policy.maxActions as number,
    maxCompletionTokens: policy.maxCompletionTokens as number,
    maxCompletionTokensPerCall: policy.maxCompletionTokensPerCall as number,
    maxDelegations: policy.maxDelegations as number,
  }
}

export function withoutTaskCheckpoint(value: unknown, taskId: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const checkpoints = value as Record<string, unknown>
  const { [taskId]: _removed, ...remaining } = checkpoints
  return remaining
}
