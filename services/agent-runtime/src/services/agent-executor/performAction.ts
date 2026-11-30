import { DELEGATE_ACTION, ASK_USER_MARKER } from './constants'
import { receiptFromResult } from './receipts'
import { returnWith, type ActionTurn, type RunContext, type TurnEnd } from './RunContext'
import { isConfigurationFailure, classifyFailure, FAILURE_CODES } from './toolFailures'
import type { ToolResult } from './types'
import { boundedActionResult } from './util'

function summarizeToolContent(content: string): string {
  const raw = (content || '').trim()
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw) as unknown
    const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
    if (!record) return ''
    const nested = (value: unknown): Record<string, unknown> | undefined =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined
    const candidates = [
      nested(nested(record.output)?.output)?.error,
      nested(record.output)?.error,
      record.error,
      record.message,
      record.reason,
      nested(record.output)?.message,
    ]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim() && !/^\s*[\[{]/.test(candidate)) {
        return candidate.trim()
      }
    }
  } catch {
    // Fall through to bounded plain-text content.
  }
  if (/^\s*[\[{]/.test(raw)) return ''
  return boundedActionResult(raw)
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

  if (isHandoffToUser(result)) {
    if (result.outcome === 'permission_required') {
      state.pendingActionRequest = {
        tool: action.tool,
        args: action.args,
        effectId: fingerprint.actionKey,
      }
    }
    state.runMetrics.pauses++
    await state.save()
    return returnWith(state.result(result.content, { reasoning: reply.reasoning }))
  }
  if (result.isError && result.outcomeKnown !== false && result.outcome === 'failure'
    && classifyFailure(result.content).code !== FAILURE_CODES.OUTCOME_UNKNOWN && isConfigurationFailure(result.content)) {
    state.configurationFailures.set(action.tool, result.content)
  }
  const ignoredNarration = shape === 'exact'
    ? ''
    : 'Only the leading action object was considered; all trailing response text was ignored.\n'

  // Propagate structured failure classification for downstream recovery paths.
  // Never repeat the identical failing call without changed conditions.
  const classified = result.isError ? classifyFailure(result.content) : null
  const failureContext = classified
    ? `\n[Failure code: ${classified.code}; retryable: ${classified.retryable}; adaptation: ${classified.adaptation}]`
    : ''

  state.tell(result.isError
    ? `${ignoredNarration}Action failed: ${boundedActionResult(result.content)}${failureContext}\nDo not repeat the failed call. Re-read the mission for provided values, then check existing configuration, the tool catalog and capability resolution. A missing runtime module is not a credential and must not be installed. Only as a last resort, reply with one line: ${ASK_USER_MARKER} <question naming the exact value, the tool needing it, and why>.`
    : `${ignoredNarration}Action result: ${boundedActionResult(result.content)}\nContinue toward the task goal. If complete, return the final answer as plain text.`)
  await state.save()
  return undefined
}
