import type { FeedEvent } from '../../stores/feedStore';

export interface ModelUsageSummary {
  calls: number;
  tokens: number;
  estimatedCost: number;
}

export interface MissionExecutionSummary {
  wallMs: number;
  brainCalls: number;
  toolCalls: number;
  delegations: number;
  retries: number;
  pauses: number;
  stalledTurns: number;
  uncertainEffects: number;
}

function runMetricsFromEvent(event: FeedEvent): Record<string, unknown> | undefined {
  const data = event.metadata || {};
  if (data.runMetrics && typeof data.runMetrics === 'object' && !Array.isArray(data.runMetrics)) {
    return data.runMetrics as Record<string, unknown>;
  }
  const nested = data.data && typeof data.data === 'object' && !Array.isArray(data.data)
    ? data.data as Record<string, unknown>
    : undefined;
  if (nested?.runMetrics && typeof nested.runMetrics === 'object' && !Array.isArray(nested.runMetrics)) {
    return nested.runMetrics as Record<string, unknown>;
  }
  return undefined;
}

export function summarizeMissionExecution(events: FeedEvent[]): MissionExecutionSummary {
  const summary: MissionExecutionSummary = {
    wallMs: 0,
    brainCalls: 0,
    toolCalls: 0,
    delegations: 0,
    retries: 0,
    pauses: 0,
    stalledTurns: 0,
    uncertainEffects: 0,
  };
  for (const event of events) {
    if (!['task_completed', 'task_incomplete', 'task_failed'].includes(event.type)) continue;
    const metrics = runMetricsFromEvent(event);
    if (!metrics) continue;
    for (const key of ['wallMs', 'brainCalls', 'toolCalls', 'delegations', 'retries', 'pauses', 'stalledTurns', 'uncertainEffects'] as const) {
      const value = typeof metrics[key] === 'number'
        ? metrics[key] as number
        : Number(metrics[key]);
      if (Number.isFinite(value)) summary[key] += value;
    }
  }
  return summary;
}

/**
 * Aggregates the model usage recorded for a mission. The per-call cost events
 * are bookkeeping, not conversation, so they are summarized instead of listed.
 */
export function summarizeModelUsage(events: FeedEvent[]): ModelUsageSummary {
  let calls = 0;
  let tokens = 0;
  let estimatedCost = 0;
  for (const event of events) {
    if (event.type !== 'cost_estimate') continue;
    calls += 1;
    const data = event.metadata || {};
    const nested = data.data && typeof data.data === 'object' && !Array.isArray(data.data)
      ? (data.data as Record<string, unknown>)
      : undefined;
    const rawTokens = data.tokensUsed ?? nested?.tokensUsed;
    const tokensUsed = typeof rawTokens === 'number' ? rawTokens : Number(rawTokens);
    if (Number.isFinite(tokensUsed)) tokens += tokensUsed;
    const rawCost = data.estimatedCost ?? data.cost ?? nested?.estimatedCost ?? nested?.cost;
    const cost = typeof rawCost === 'number' ? rawCost : Number(rawCost);
    if (Number.isFinite(cost)) estimatedCost += cost;
  }
  return { calls, tokens, estimatedCost };
}
