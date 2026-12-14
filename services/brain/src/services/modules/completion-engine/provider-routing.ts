import { logger } from '../../../utils/logger';
import {
  BRAIN_MODEL_SELECTION_EXHAUSTED,
  BRAIN_MODEL_SELECTION_RETRY,
  Stage7Error,
} from '@stage7/shared';
import {
  HARD_ERROR_COOLDOWN_MS,
  RATE_LIMIT_COOLDOWN_MS,
  modelRoutingKey,
  ModelCooldownManager,
} from '../ModelCooldownManager';
import { withProviderTimeout } from './timeouts';
import type { CompletionOptions, CompletionResult } from '../../BrainService';
import type { CompletionRequest, CompletionResponse } from '../../../providers/Provider';
import type { ModelRouter } from '../../ModelRouter';
import type { ProviderManager } from '../ProviderManager';
import type { CircuitBreakerManager } from '../CircuitBreakerManager';
import type { RoutingSessionManager } from '../RoutingSessionManager';
import type { SpendReservation } from '../../SpendGate';
import type { Candidate, CompletionAttemptContext } from './CompletionAttemptContext';
import { buildCompletionRequest } from './request-building';
import { buildResult, estimateCost, processSuccess } from './response-processing';
import { classifyError, handleNoCandidates, throwFinalError } from './error-handling';
import { enforceSpendLimit, refundSpend } from './spend-usage';

export interface ProviderRouterRunServices {
  spendLimiter: {
    enforceSpendLimit(
      prompt: string,
      options: CompletionOptions,
      startTime: number,
      promptPreview: string,
      router: ModelRouter,
    ): Promise<SpendReservation | null>;
  };
  spendGate: {
    refund(reservation: SpendReservation): void;
    reconcile(reservation: SpendReservation, estimatedCost: number | undefined): void;
  };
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
  brainLogService: { addLog(entry: unknown): void };
  complaintTracker: { recordRequestId(requestId: string, provider: string, model: string, routingSessionKey?: string): void };
  cache: { set(key: string, value: unknown): Promise<void> };
  updateProviderHealth: (provider: string, success: boolean) => void;
  recordRoutingSessionAttempts: (sessionId: string | undefined, modelIds: Iterable<string>) => void;
}

export class ProviderRouter {
  constructor(
    private readonly router: ModelRouter,
    private readonly providerManager: ProviderManager,
    private readonly circuitBreakerManager: CircuitBreakerManager,
    private readonly modelCooldownManager: ModelCooldownManager,
    private readonly routingSessionManager: RoutingSessionManager,
  ) {}

  async run(ctx: CompletionAttemptContext, services: ProviderRouterRunServices): Promise<CompletionResult> {
    const { maxRetries } = ctx;
    const reportedOpenCircuits = new Set<string>();
    const unavailableProviders = new Set<string>();
    let lastFailureWasLogged = false;
    const maxRetriesPerProvider = maxRetries;

    const session = ctx.routingSessionKey ? this.routingSessionManager.getRoutingSession(ctx.routingSessionKey) : undefined;
    ctx.attemptedModelIds = new Set(session?.attemptedModelIds || []);
    for (const candidate of ctx.eligibleCandidates) {
      const key = modelRoutingKey(candidate.model);
      if (this.modelCooldownManager.isModelInCooldown(key)) ctx.attemptedModelIds.add(key);
    }
    ctx.attemptedThisCall = new Set<string>();
    ctx.candidates = this.router.getCandidates({ ...ctx.routingOptions, excludedModelIds: ctx.attemptedModelIds });

    if (!ctx.candidates || ctx.candidates.length === 0) {
      const attemptedEligibleModelCount = ctx.eligibleCandidates.filter((candidate) =>
        ctx.attemptedModelIds.has(modelRoutingKey(candidate.model))).length;
      handleNoCandidates(ctx, ctx.eligibleCandidates, attemptedEligibleModelCount, {
        spendGate: services.spendGate,
        brainLogService: services.brainLogService,
      });
    }

    await enforceSpendLimit(ctx, { spendLimiter: services.spendLimiter, brainLogService: services.brainLogService }, this.router);

    for (const candidate of ctx.candidates) {
      if (Date.now() >= ctx.completionDeadline) {
        ctx.lastErr = new Error('Brain completion deadline expired before the next eligible model could be attempted');
        break;
      }
      if (Date.now() + ctx.attemptCostMs > ctx.completionDeadline) {
        ctx.lastErr = new Error('Brain completion deadline did not leave enough time for the next eligible model attempt');
        break;
      }
      const routingKey = modelRoutingKey(candidate.model);
      const provider = this.providerManager.findProviderById(candidate.model.provider);
      if (!provider) {
        ctx.attemptedModelIds.add(routingKey);
        ctx.attemptedThisCall.add(routingKey);
        ctx.lastErr = new Error(`Provider '${candidate.model.provider}' is not registered`);
        logger.warn({ candidate }, 'Skipping candidate: provider not registered');
        continue;
      }
      if (!provider.isAvailable()) {
        ctx.attemptedModelIds.add(routingKey);
        ctx.attemptedThisCall.add(routingKey);
        ctx.lastErr = new Error(`Provider '${provider.id}' is not available`);
        logger.warn({ provider: provider.id }, 'Skipping candidate: provider not available');
        continue;
      }
      if (unavailableProviders.has(provider.id)) {
        ctx.attemptedModelIds.add(routingKey);
        ctx.attemptedThisCall.add(routingKey);
        continue;
      }

      const req: CompletionRequest = buildCompletionRequest(candidate, ctx.messagesBase, ctx.options);
      ctx.candidateStartTime = Date.now();
      logger.info({ provider: provider.id, model: candidate.model.id }, 'Dispatching completion (candidate)');
      ctx.lastCandidate = { id: candidate.model.id, provider: provider.id };
      const breaker = this.circuitBreakerManager.getOrCreateBreaker(provider.id);
      if (breaker.getState() === 'open') {
        ctx.attemptedModelIds.add(routingKey);
        ctx.attemptedThisCall.add(routingKey);
        const circuitError = new Error(
          `Provider temporarily unavailable after repeated failures. Retry in about ${Math.max(1, Math.ceil(breaker.getRemainingCooldownMs() / 1000))} seconds.`,
        );
        ctx.lastErr = circuitError;
        if (!reportedOpenCircuits.has(provider.id)) {
          services.brainLogService.addLog({
            type: 'error',
            model: candidate.model.id,
            provider: provider.id,
            promptPreview: ctx.promptPreview,
            missionId: ctx.options.missionId,
            success: false,
            durationMs: Date.now() - ctx.startTime,
            error: circuitError.message,
          });
          reportedOpenCircuits.add(provider.id);
          lastFailureWasLogged = true;
        }
        continue;
      }

      for (let attempt = 0; attempt < maxRetriesPerProvider; attempt++) {
        if (Date.now() >= ctx.completionDeadline) break;
        if (Date.now() + ctx.attemptCostMs > ctx.completionDeadline) break;
        try {
          ctx.attemptedModelIds.add(routingKey);
          ctx.attemptedThisCall.add(routingKey);
          const response: CompletionResponse = await withProviderTimeout(provider.complete(req));
          if (typeof response.content !== 'string' || response.content.trim().length === 0) {
            const emptyCompletionError = new Error('Provider returned an empty completion');
            ctx.lastErr = emptyCompletionError;
            ctx.lastFailureWasLogged = true;
            services.brainLogService.addLog({
              type: 'error',
              model: candidate.model.id,
              provider: provider.id,
              promptPreview: ctx.promptPreview,
              missionId: ctx.options.missionId,
              success: false,
              durationMs: Date.now() - ctx.startTime,
              error: emptyCompletionError.message,
            });
            await services.performanceMetricsService.recordPerformanceMetrics(
              candidate.model.id,
              provider.id,
              Date.now() - ctx.candidateStartTime,
              undefined,
              undefined,
              false,
              this.router,
            );
            break;
          }
          breaker.recordSuccess();
          this.modelCooldownManager.clearModelCooldown(routingKey);
          const result = buildResult(response, candidate, provider, ctx.requestId);
          await processSuccess(
            ctx,
            result,
            response,
            candidate,
            ctx.candidateStartTime,
            this.router,
            {
              brainLogService: services.brainLogService,
              performanceMetricsService: services.performanceMetricsService,
              complaintTracker: services.complaintTracker,
              cache: services.cache,
              spendGate: services.spendGate,
            },
            services.updateProviderHealth,
            services.recordRoutingSessionAttempts,
            routingKey,
            ctx.attemptedThisCall,
          );
          return result;
        } catch (err) {
          ctx.lastErr = err;
          ctx.lastFailureWasLogged = false;
          const errMsg = err instanceof Error ? err.message : String(err);
          logger.warn({ provider: provider.id, model: candidate.model.id, attempt, err: errMsg }, 'Candidate attempt failed');
          const classification = classifyError(errMsg);
          if (classification === 'timeout') {
            breaker.recordFailure();
            logger.warn({ provider: provider.id, model: candidate.model.id, err: errMsg }, 'Provider timed out - trying next candidate');
            services.brainLogService.addLog({
              type: 'error',
              model: candidate.model.id,
              provider: provider.id,
              promptPreview: ctx.promptPreview,
              missionId: ctx.options.missionId,
              success: false,
              durationMs: Date.now() - ctx.startTime,
              error: errMsg,
            });
            services.updateProviderHealth(provider.id, false);
            await services.performanceMetricsService.recordPerformanceMetrics(candidate.model.id, provider.id, Date.now() - ctx.candidateStartTime, undefined, undefined, false, this.router);
            this.modelCooldownManager.recordModelCooldown(routingKey, errMsg, RATE_LIMIT_COOLDOWN_MS);
            break;
          }
          if (classification === 'providerFatal') {
            unavailableProviders.add(provider.id);
            logger.error({ provider: provider.id, model: candidate.model.id, err: errMsg }, 'Provider configuration, credit, or quota error; skipping further attempts for this provider');
            try {
              this.circuitBreakerManager.trip(provider.id);
            } catch (e) {
              logger.warn({ e }, 'Failed to trip circuit-breaker for provider');
            }
            services.brainLogService.addLog({
              type: 'error',
              model: candidate.model.id,
              provider: provider.id,
              promptPreview: ctx.promptPreview,
              missionId: ctx.options.missionId,
              success: false,
              durationMs: Date.now() - ctx.startTime,
              error: errMsg,
              modelIssue: false,
            });
            services.updateProviderHealth(provider.id, false);
            await services.performanceMetricsService.recordPerformanceMetrics(candidate.model.id, provider.id, Date.now() - ctx.candidateStartTime, undefined, undefined, false, this.router);
            ctx.lastFailureWasLogged = true;
            break;
          }
          if (classification === 'modelSpecific') {
            breaker.reset();
            logger.warn({ provider: provider.id, model: candidate.model.id, err: errMsg }, 'Model-specific error - skipping to next candidate');
            this.modelCooldownManager.recordModelCooldown(routingKey, errMsg, HARD_ERROR_COOLDOWN_MS);
            services.brainLogService.addLog({
              type: 'error',
              model: candidate.model.id,
              provider: provider.id,
              promptPreview: ctx.promptPreview,
              missionId: ctx.options.missionId,
              success: false,
              durationMs: Date.now() - ctx.startTime,
              error: errMsg,
              modelIssue: true,
            });
            services.updateProviderHealth(provider.id, false);
            await services.performanceMetricsService.recordPerformanceMetrics(candidate.model.id, provider.id, Date.now() - ctx.candidateStartTime, undefined, undefined, false, this.router);
            ctx.lastFailureWasLogged = true;
            break;
          }
          if (classification === 'rateLimit') {
            this.modelCooldownManager.recordModelCooldown(routingKey, errMsg, RATE_LIMIT_COOLDOWN_MS);
            logger.warn({ provider: provider.id, model: candidate.model.id, err: errMsg }, 'Model rate-limited - trying next candidate');
            services.brainLogService.addLog({
              type: 'error',
              model: candidate.model.id,
              provider: provider.id,
              promptPreview: ctx.promptPreview,
              missionId: ctx.options.missionId,
              success: false,
              durationMs: Date.now() - ctx.startTime,
              error: errMsg,
            });
            services.updateProviderHealth(provider.id, false);
            await services.performanceMetricsService.recordPerformanceMetrics(candidate.model.id, provider.id, Date.now() - ctx.candidateStartTime, undefined, undefined, false, this.router);
            ctx.lastFailureWasLogged = true;
            break;
          }
          breaker.recordFailure();
          if (attempt < maxRetriesPerProvider - 1) {
            const backoffMs = 250 * (attempt + 1);
            await new Promise((res) => setTimeout(res, backoffMs));
            continue;
          }
          await services.performanceMetricsService.recordPerformanceMetrics(candidate.model.id, provider.id, Date.now() - ctx.candidateStartTime, undefined, undefined, false, this.router);
          services.brainLogService.addLog({
            type: 'error',
            model: candidate.model.id,
            provider: provider.id,
            promptPreview: ctx.promptPreview,
            missionId: ctx.options.missionId,
            success: false,
            durationMs: Date.now() - ctx.startTime,
            error: errMsg,
          });
          ctx.lastFailureWasLogged = true;
          break;
        }
      }
    }

    throwFinalError(ctx, {
      spendGate: services.spendGate,
      brainLogService: services.brainLogService,
    });
  }
}
