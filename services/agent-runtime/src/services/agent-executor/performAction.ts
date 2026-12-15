import { DELEGATE_ACTION, ASK_USER_MARKER } from './constants'
import { receiptFromResult } from './receipts'
import { returnWith, type ActionTurn, type RunContext, type TurnEnd } from './RunContext'
import { isConfigurationFailure, classifyFailure, FAILURE_CODES, type ClassifiedFailure, type FailureCode } from './toolFailures'

/**
 * Map the tool-executor's failure category to this layer's failure code.
 *
 * `plugin_defect` maps to TRANSIENT_SERVICE_ERROR because the executor is
 * expected to have healed it and the remaining action is a bounded retry — it is
 * emphatically NOT TOOL_MISSING, which would send the agent hunting for another
 * tool when the right fix was in this tool's own request.
 */
function failureCodeFor(verdict: { category?: string; retryable?: boolean; codeHealable?: boolean }): FailureCode {
  switch (verdict.category) {
    case 'provider_auth': return FAILURE_CODES.CREDENTIAL_REQUIRED
    case 'provider_rejection': return FAILURE_CODES.UNKNOWN_FAILURE
    case 'plugin_defect': return verdict.codeHealable ? FAILURE_CODES.TRANSIENT_SERVICE_ERROR : FAILURE_CODES.UNKNOWN_FAILURE
    case 'validation': return FAILURE_CODES.UNKNOWN_FAILURE
    case 'missing_tool': return FAILURE_CODES.TOOL_MISSING
    case 'timeout':
    case 'network':
    case 'execution':
      return FAILURE_CODES.TRANSIENT_SERVICE_ERROR
    default:
      return verdict.retryable ? FAILURE_CODES.TRANSIENT_SERVICE_ERROR : FAILURE_CODES.UNKNOWN_FAILURE
  }
}
import type { ToolResult } from './types'
import { boundedActionResult } from './util'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function jsonErrorCandidate(record: Record<string, unknown>): string | undefined {
  const candidates = [
    asRecord(asRecord(record.output)?.output)?.error,
    asRecord(record.output)?.error,
    record.error,
    record.message,
    record.reason,
    asRecord(record.output)?.message,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() && !/^\s*[\[{]/.test(candidate)) {
      return candidate.trim()
    }
  }
  return undefined
}

function summarizeToolContent(content: string): string {
  const raw = (content || '').trim()
  if (!raw) return ''
  try {
    const record = asRecord(JSON.parse(raw) as unknown)
    if (!record) return ''
    const candidate = jsonErrorCandidate(record)
    if (candidate !== undefined) return candidate
  } catch {
    // Fall through to bounded plain-text content.
  }
  if (/^\s*[\[{]/.test(raw)) return ''
  return boundedActionResult(raw)
}

function failureContextFor(result: ToolResult): string {
  const executorVerdict = result.classified
  const classified = result.isError
    ? executorVerdict
      ? {
        code: failureCodeFor(executorVerdict),
        retryable: executorVerdict.retryable === true,
        remediation: executorVerdict.remediation,
        owner: executorVerdict.owner,
      } as { code: FailureCode; retryable: boolean; remediation?: string; owner?: string; adaptation?: ClassifiedFailure['adaptation'] }
      : (classifyFailure(result.content) as { code: FailureCode; retryable: boolean; remediation?: string; owner?: string; adaptation?: ClassifiedFailure['adaptation'] })
    : null
  const remediation = executorVerdict?.remediation
    ? `; do: ${executorVerdict.remediation}`
    : ''
  return classified
    ? `\n[Failure code: ${classified.code}; retryable: ${classified.retryable}${classified.adaptation ? `; adaptation: ${classified.adaptation}` : ''}${remediation}]`
    : ''
}

function recordActionReceipt(
  rc: RunContext,
  turn: ActionTurn,
  result: ToolResult,
  executionId: string,
): void {
  const { state } = rc
  const { action, fingerprint } = turn
  if (result.outcomeKnown === false) {
    state.settleEffect(fingerprint.actionKey, 'uncertain', false)
    state.markTainted(`Uncertain tool outcome for '${action.tool}'`)
  } else if (isHandoffToUser(result)) {
    state.settleEffect(fingerprint.actionKey, 'approval_pending')
  } else {
    state.settleEffect(fingerprint.actionKey, 'completed', result.outcomeKnown)
  }
  state.actionReceipts.push(receiptFromResult(action.tool, result, fingerprint.actionKey, {
    effectId: fingerprint.actionKey,
    executionId: result.executionId || executionId,
    effectStatus: result.outcomeKnown === false
      ? 'uncertain'
      : isHandoffToUser(result)
        ? 'approval_pending'
        : 'completed',
    canonicalArgs: action.args,
    ...(state.fallbackToolIds.has(action.tool) ? { fallbackForToolId: state.fallbackToolIds.get(action.tool) } : {}),
  }))
  if (action.tool !== DELEGATE_ACTION && action.tool !== '__list_tools') {
    state.markTainted(`External or tool-produced content from '${action.tool}'`)
  }
}

async function handoffTurnEnd(
  rc: RunContext,
  turn: ActionTurn,
  result: ToolResult,
): Promise<TurnEnd | undefined> {
  const { state } = rc
  if (!isHandoffToUser(result)) return undefined
  if (result.outcome === 'permission_required') {
    state.pendingActionRequest = {
      tool: turn.action.tool,
      args: turn.action.args,
      effectId: turn.fingerprint.actionKey,
    }
  }
  state.runMetrics.pauses++
  await state.save()
  return returnWith(state.result(result.content, { reasoning: turn.reply.reasoning }))
}

function noteConfigurationFailure(rc: RunContext, turn: ActionTurn, result: ToolResult): void {
  if (result.isError && result.outcomeKnown !== false && result.outcome === 'failure'
    && classifyFailure(result.content).code !== FAILURE_CODES.OUTCOME_UNKNOWN && isConfigurationFailure(result.content)) {
    rc.state.configurationFailures.set(turn.action.tool, result.content)
  }
}

const isHandoffToUser = (result: ToolResult): boolean =>
  result.outcome === 'permission_required' || result.outcome === 'question_asked'

/**
 * Executes the (already vetted) action, records its receipt, and reports the
 * result back to the Brain. Returns a `TurnEnd` only when the run must stop here
 * (the user has to answer or grant permission).
 */
export async function performAction(rc: RunContext, turn: ActionTurn): Promise<TurnEnd | undefined> {
  const { state, deps, definition, context, toolPolicy } = rc
  const { action, tools, reply, fingerprint, shape } = turn

  state.toolCalls++
  if (action.tool === DELEGATE_ACTION) state.delegations++
  const executionId = `${context.missionId}:${definition.id}:${fingerprint.actionKey}`
  const effectAction = { ...action, executionId }
  state.claimEffect({
    effectId: fingerprint.actionKey,
    actionKey: fingerprint.actionKey,
    executionId,
    toolId: action.tool,
    canonicalArgs: action.args,
  })
  await state.save(fingerprint.signature)

  const previousConfigurationFailure = state.configurationFailures.get(action.tool)
  let result: ToolResult = previousConfigurationFailure
    ? {
      isError: true,
      outcome: 'failure' as const,
      content: `Tool '${action.tool}' was already blocked by missing configuration: ${previousConfigurationFailure}. Do not retry it or invent credentials; use another capability or report the blocker.`,
    }
    : await deps.actions.execute(effectAction, tools, definition, context, toolPolicy, reply.completion.requestId)
  recordActionReceipt(rc, turn, result, executionId)
  const handoff = await handoffTurnEnd(rc, turn, result)
  if (handoff) return handoff
  noteConfigurationFailure(rc, turn, result)
  const ignoredNarration = shape === 'exact'
    ? ''
    : 'Only the leading action object was considered; all trailing response text was ignored.\n'
  const failureContext = failureContextFor(result)
  state.tell(result.isError
    ? `${ignoredNarration}Action failed: ${boundedActionResult(result.content)}${failureContext}\nDo not repeat the failed call. Re-read the mission for provided values, then check existing configuration, the tool catalog and capability resolution. A missing runtime module is not a credential and must not be installed. Only as a last resort, reply with one line: ${ASK_USER_MARKER} <question naming the exact value, the tool needing it, and why>.`
    : `${ignoredNarration}Action result: ${boundedActionResult(result.content)}\nContinue toward the task goal. If complete, return the final answer as plain text.`)
  await state.save()
  return undefined
}
