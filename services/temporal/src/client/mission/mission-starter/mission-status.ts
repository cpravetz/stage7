import { sanitizeAgentMessage } from '@stage7/shared';
import { WorkflowResult } from '../../../types/workflow';

export function reviewGapSummary(gap: string): string {
  const friendly = gap.replace(/\baction receipt(s?)\b/gi, 'recorded result$1');
  const complete = sanitizeAgentMessage(friendly, '').text;
  if (complete) return complete.length > 1000 ? `${complete.slice(0, 997)}...` : complete;
  const firstSentence = friendly.split(/(?<=[.!?])\s+/)[0] || '';
  const summary = sanitizeAgentMessage(firstSentence, '').text;
  return summary.length > 1000 ? `${summary.slice(0, 997)}...` : summary;
}

/**
 * A mission is only failed when no LLM remains able to process prompts. Everything
 * else — service hiccups, fetch failures/timeouts, malformed agent responses, HTTP 5xx
 * from the agent runtime, tool/transport errors — is recoverable and must leave the
 * mission runnable so the orchestrator can retry incrementally.
 */
const LLM_EXHAUSTION_PATTERNS: RegExp[] = [
  /MODEL_SELECTION_EXHAUSTED/i,
  /\bMODEL_EXHAUSTED\b/,
  /exhausted every eligible model/i,
  /no (?:eligible|available) (?:llm|model|provider)/i,
  /all models (?:are )?unavailable/i,
  /no llm (?:provider )?(?:available|configured)/i,
  /model routing made no progress/i,
  /every eligible model was attempted/i,
];

export function missionFailureEndState(error: unknown, message: string): 'failed' | 'recoverable' {
  const failureCode = typeof (error as { failureCode?: unknown })?.failureCode === 'string'
    ? (error as { failureCode: string }).failureCode
    : undefined;
  if (failureCode === 'MODEL_EXHAUSTED') return 'failed';
  return LLM_EXHAUSTION_PATTERNS.some((pattern) => pattern.test(message)) ? 'failed' : 'recoverable';
}

export function missionStatus(result: unknown): WorkflowResult['status'] {
  const outputs = result && typeof result === 'object'
    ? (result as { outputs?: { status?: string } }).outputs
    : undefined;
  if (
    outputs?.status === 'awaiting_review'
    || outputs?.status === 'awaiting_clarification'
    || outputs?.status === 'awaiting_user_input'
    || outputs?.status === 'awaiting_permission'
    || outputs?.status === 'rejected_at_phase'
  ) {
    return 'awaiting_review';
  }
  return outputs?.status === 'completed' ? 'completed' : 'incomplete';
}
