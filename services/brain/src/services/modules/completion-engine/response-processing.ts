import { httpRequest, interServiceTimeoutMs, logger } from '@stage7/shared';
import type { CompletionOptions, CompletionResult } from '../../BrainService';
import type { CompletionRequest, CompletionResponse } from '../../../providers/Provider';
import type { ModelRouter } from '../../ModelRouter';
import type { CompletionAttemptContext } from './CompletionAttemptContext';

export interface ResponseServices {
  brainLogService: { addLog(entry: unknown): void };
  spendGate: { reconcile(reservation: import('../../SpendGate').SpendReservation, estimatedCost: number | undefined): void };
  performanceMetricsService: {
    recordPerformanceMetrics(
      model: string,
      provider: string,
      latencyMs: number,
      tokensUsed: number | undefined,
      cost: number | undefined,
      success: boolean,
      router: ModelRouter,
    ): Promise<void>;
  };
  complaintTracker: { recordRequestId(requestId: string, provider: string, model: string, routingSessionKey?: string): void };
  cache: { set(key: string, value: unknown): Promise<void> };
}

export function buildResult(
  response: CompletionResponse,
  candidate: { model: { id: string } },
  provider: { id: string },
  requestId: string,
): CompletionResult {
  return {
    content: response.content,
    model: response.model || candidate.model.id,
    provider: response.provider || provider.id,
    cached: false,
    tokensUsed: response.tokensUsed,
    requestId,
    reasoning: response.reasoning,
  };
}

export function estimateCost(response: CompletionResponse, candidate: { model: { costPer1kTokens: number } }): number | undefined {
  return typeof response.tokensUsed === 'number' && typeof candidate.model.costPer1kTokens === 'number'
    ? (response.tokensUsed / 1000) * candidate.model.costPer1kTokens
    : undefined;
}

export async function processSuccess(
  ctx: CompletionAttemptContext,
  result: CompletionResult,
  response: CompletionResponse,
  candidate: { model: { id: string; costPer1kTokens: number } },
  candidateStartTime: number,
  router: ModelRouter,
  services: ResponseServices,
  updateProviderHealth: (provider: string, success: boolean) => void,
  recordRoutingSessionAttempts: (sessionId: string | undefined, modelIds: Iterable<string>) => void,
  routingKey: string,
  attemptedThisCall: Set<string>,
): Promise<void> {
  const estimatedCost = estimateCost(response, candidate);
  if (ctx.spendReservation) services.spendGate.reconcile(ctx.spendReservation, estimatedCost);
  services.brainLogService.addLog({
    type: 'completion',
    model: result.model,
    provider: result.provider,
    promptPreview: ctx.promptPreview,
    prompt: ctx.prompt,
    content: result.content,
    missionId: ctx.options.missionId,
    success: true,
    durationMs: Date.now() - ctx.startTime,
    tokensUsed: response.tokensUsed,
    estimatedCost,
  });
  updateProviderHealth(result.provider, true);
  recordRoutingSessionAttempts(ctx.routingSessionKey, Array.from(attemptedThisCall).filter((attemptedModelId) => attemptedModelId !== routingKey));
  await services.performanceMetricsService.recordPerformanceMetrics(result.model, result.provider, Date.now() - candidateStartTime, response.tokensUsed, estimatedCost, true, router);
  services.complaintTracker.recordRequestId(ctx.requestId, result.provider, result.model, ctx.routingSessionKey);
  if (!ctx.routingSessionKey) await services.cache.set(ctx.cacheKey, result);
  await publishCostEvent(ctx.options, result, response.tokensUsed, estimatedCost);
}

export async function publishCostEvent(options: CompletionOptions, result: CompletionResult, tokensUsed: number | undefined, estimatedCost: number | undefined): Promise<void> {
  const missionId = options.missionId;
  if (!missionId) return;
  try {
    const persistenceUrl = process.env.ARTIFACTS_URL || process.env.PERSISTENCE_URL || 'http://artifacts:4200';
    const event = {
      type: 'cost_estimate',
      timestamp: Date.now(),
      data: {
        model: result.model,
        provider: result.provider,
        tokensUsed,
        estimatedCost,
      },
    };
    await httpRequest(`${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
      timeoutMs: interServiceTimeoutMs(),
    }).catch((e) => logger.warn({ err: e instanceof Error ? e.message : String(e), missionId }, 'Failed to post cost event to artifacts'));
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.message : String(e) }, 'Error while attempting to publish cost event');
  }
}
