import type { AgentDefinition } from '../../types'
import type { BrainClient } from './BrainClient'
import type { TaskSpec } from './requirements'

export type AskKind = 'literal_fact' | 'authorization' | 'mission_choice'

export interface AskPolicyDecision {
  kind: AskKind
  allowed: boolean
  reason: string
}

export async function classifyAskPolicy(
  brain: BrainClient,
  definition: AgentDefinition,
  missionId: string,
  spec: TaskSpec,
  question: string,
  priorUserContext?: unknown,
): Promise<AskPolicyDecision | undefined> {
  const missionGoal = spec.missionGoal || spec.prompt
  const taskObjective = typeof spec.taskContext.taskObjective === 'string'
    ? spec.taskContext.taskObjective
    : question
  const systemPrompt = [
    'You are the mission ask-policy judge.',
    'Return one JSON object only:',
    '{"kind":"literal_fact|authorization|mission_choice","allowed":true|false,"reason":"brief reason"}',
    'Mission choices include strategy, product, market, role, staffing, platform, tool, implementation, and plan decisions assigned to the Agent.',
    'allow literal_fact only for a genuinely indispensable external fact that is unavailable from mission context and cannot reasonably be inferred.',
    'allow authorization only for explicit side-effect permission or account/credential authorization.',
    'fail closed: if the question is ambiguous or looks like mission abdication, classify mission_choice and allowed=false.',
  ].join('\n')
  try {
    const result = await brain.complete(
      definition,
      missionId,
      systemPrompt,
      [{
        role: 'user',
        content: JSON.stringify({
          missionGoal,
          taskObjective,
          question,
          ...(priorUserContext !== undefined ? { priorUserContext } : {}),
        }),
      }],
      256,
      spec.routingSessionId,
      'accuracy',
      typeof spec.taskContext.userId === 'string' ? spec.taskContext.userId : undefined,
    )
    return parseAskPolicyDecision(result.content || '')
  } catch {
    return undefined
  }
}

export function parseAskPolicyDecision(text: string): AskPolicyDecision | undefined {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const value = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>
    if (!['literal_fact', 'authorization', 'mission_choice'].includes(String(value.kind))) return undefined
    if (typeof value.allowed !== 'boolean') return undefined
    if (typeof value.reason !== 'string') return undefined
    return {
      kind: value.kind as AskKind,
      allowed: value.allowed,
      reason: value.reason,
    }
  } catch {
    return undefined
  }
}
