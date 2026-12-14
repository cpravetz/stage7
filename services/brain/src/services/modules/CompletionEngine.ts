import * as crypto from 'crypto';
import {
  BRAIN_MODEL_SELECTION_EXHAUSTED,
  BRAIN_MODEL_SELECTION_RETRY,
  Stage7Error,
  httpRequest,
  interServiceTimeoutMs,
} from '@stage7/shared';
import { ModelRouter } from '../ModelRouter';
import { SemanticCache } from '../SemanticCache';
import { ContextManager } from '../ContextManager';
import { EntityMemoryStore } from '../EntityMemoryStore';
import { getSpendGate } from '../SpendGate';
import type { SpendReservation } from '../SpendGate';
import type { CompletionOptions, CompletionResult } from '../BrainService';
import type { CompletionRequest, CompletionResponse, LLMProvider } from '../../providers/Provider';
import { logger } from '../../utils/logger';
import { providerTimeoutMs } from '../../utils/providerFetch';
import { ProviderManager } from './ProviderManager';
import { CircuitBreakerManager } from './CircuitBreakerManager';
import {
  HARD_ERROR_COOLDOWN_MS,
  RATE_LIMIT_COOLDOWN_MS,
  ModelCooldownManager,
  modelRoutingKey,
} from './ModelCooldownManager';
import { RoutingSessionManager } from './RoutingSessionManager';
import { SpendLimiter } from './SpendLimiter';
import { PerformanceMetricsService } from './PerformanceMetricsService';
import { BrainLogService } from './BrainLogService';
import { ComplaintTracker } from './ComplaintTracker';
import { EmbeddingCandidateFinder } from './EmbeddingCandidateFinder';

export function providerAttemptTimeoutMs(): number {
  const configured = Number(process.env.BRAIN_PROVIDER_ATTEMPT_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 310000;
}

export async function withProviderTimeout<T>(operation: Promise<T>): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error(`Provider attempt timed out after ${providerAttemptTimeoutMs()}ms`)), providerAttemptTimeoutMs());
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export interface CompletionEngineDependencies {
  router: ModelRouter;
  cache: SemanticCache;
  context: ContextManager;
  providerManager: ProviderManager;
  circuitBreakerManager: CircuitBreakerManager;
  modelCooldownManager: ModelCooldownManager;
  routingSessionManager: RoutingSessionManager;
  spendLimiter: SpendLimiter;
  performanceMetricsService: PerformanceMetricsService;
  brainLogService: BrainLogService;
  complaintTracker: ComplaintTracker;
  embeddingCandidateFinder: EmbeddingCandidateFinder;
}

export class CompletionEngine {
  private readonly router: ModelRouter;
  private readonly cache: SemanticCache;
  private readonly context: ContextManager;
  private readonly providerManager: ProviderManager;
  private readonly circuitBreakerManager: CircuitBreakerManager;
  private readonly modelCooldownManager: ModelCooldownManager;
  private readonly routingSessionManager: RoutingSessionManager;
  private readonly spendLimiter: SpendLimiter;
  private readonly performanceMetricsService: PerformanceMetricsService;
  private readonly brainLogService: BrainLogService;
  private readonly complaintTracker: ComplaintTracker;
  private readonly embeddingCandidateFinder: EmbeddingCandidateFinder;
  // SpendLimiter owns the pre-call enforce; reconcile/refund act on the same
  // process-wide gate instance the limiter reserves through.
  private readonly spendGate = getSpendGate();
  private llmSettingsCache: { freeModelsOnly: boolean; fetchedAt: number } | null = null;
  private readonly LLMS_SETTINGS_TTL_MS = 30000; // 30 seconds

  constructor(deps: CompletionEngineDependencies) {
    this.router = deps.router;
    this.cache = deps.cache;
    this.context = deps.context;
    this.providerManager = deps.providerManager;
    this.circuitBreakerManager = deps.circuitBreakerManager;
    this.modelCooldownManager = deps.modelCooldownManager;
    this.routingSessionManager = deps.routingSessionManager;
    this.spendLimiter = deps.spendLimiter;
    this.performanceMetricsService = deps.performanceMetricsService;
    this.brainLogService = deps.brainLogService;
    this.complaintTracker = deps.complaintTracker;
    this.embeddingCandidateFinder = deps.embeddingCandidateFinder;
  }

  /**
   * The embedding-capable provider/model pair, probed with a five-minute
   * cache so callers do not refresh the model catalogue per request. Null
   * means no configured provider exposes an embedding model — the normal
   * local state — and callers degrade to their non-semantic path.
   */
  async embeddingCandidate(): Promise<{ provider: LLMProvider; modelId: string } | null> {
    return this.embeddingCandidateFinder.findEmbeddingCandidate();
  }

  private updateProviderHealth(provider: string, success: boolean) {
    const breaker = this.circuitBreakerManager.getCircuitBreaker(provider);
    const state = breaker?.getState() ?? 'closed';
    const failureCount = breaker?.getFailureCount() ?? 0;
    this.router.updateProviderHealth({
      provider,
      circuitState: state,
      failureCount,
      recentSuccess: success,
    });
  }

  async complete(prompt: string, options: CompletionOptions = {}): Promise<CompletionResult> {
    const startTime = Date.now();
    let systemPrompt = options.systemPrompt;
    if (options.entityId) {
      const memories = await EntityMemoryStore.getInstance().getActive(
        options.entityId,
        options.assistantId,
        options.tenantId,
      );
      const memoryNudge = this.context.formatMemoryNudges(memories);
      if (memoryNudge) systemPrompt = [memoryNudge, systemPrompt].filter(Boolean).join('\n\n');
    }
    const requestId = `brain_${startTime}_${crypto.randomBytes(6).toString('hex')}`;
    const attemptTimeout = providerAttemptTimeoutMs();
    // A candidate attempt cannot cost more than the lower of the two
    // ceilings: the provider fetch timeout fires before the attempt ceiling,
    // so the completion deadline has to be budgeted against that smaller
    // cost. Budgeting against the attempt ceiling alone made the deadline
    // fit fewer candidates than it was meant to, and the leftover budget
    // then expired between candidates instead of paying for another one.
    const attemptCostMs = Math.min(attemptTimeout, providerTimeoutMs());
    const maxRetries = 2;
    const configuredDeadline = Number(process.env.BRAIN_COMPLETION_DEADLINE_MS);
    const defaultDeadline = Math.max(attemptTimeout, Math.min(attemptTimeout * 3, 900000));
    const completionDeadline = startTime + (Number.isFinite(configuredDeadline) && configuredDeadline > 0 ? configuredDeadline : defaultDeadline);
    const promptPreview = prompt.slice(0, 120);

    const promptHash = crypto.createHash('sha256').update(prompt).digest('hex').slice(0, 16);
    const systemHash = systemPrompt
      ? crypto.createHash('sha256').update(systemPrompt).digest('hex').slice(0, 8)
      : 'none';
    const formatHash = `${options.inputFormat || 'none'}:${options.outputFormat || 'none'}`;
    const cacheKey = `brain:complete:auto:${promptHash}:${systemHash}:${formatHash}`;
    const routingSessionId = options.routingSessionId?.trim();
    const routingSessionKey = routingSessionId
      ? `${options.missionId || 'brain'}:${routingSessionId}`
      : undefined;

    const cached = routingSessionKey ? null : await this.cache.get(cacheKey);
    if (cached) {
      logger.info({ cacheKey }, 'Cache hit');
      const cachedResult = cached as CompletionResult;
      this.brainLogService.addLog({
        type: 'cache_hit',
        model: cachedResult.model,
        provider: cachedResult.provider,
        promptPreview,
        prompt,
        content: cachedResult.content,
        missionId: options.missionId,
        success: true,
        durationMs: Date.now() - startTime,
      });
      // Ensure requestId mapping exists for cached responses
      if (cachedResult.requestId) {
        this.complaintTracker.recordRequestId(cachedResult.requestId, cachedResult.provider, cachedResult.model);
      }
      return { ...cachedResult, cached: true };
    }

    // Pre-call spend gate: after the cache lookup (cached answers cost
    // nothing and still serve when capped) and before candidate selection,
    // so every billable call passes the gate exactly once. The limiter
    // logs a fail-closed refusal itself; the brain log entry the refusal
    // always carried is recorded here before propagating.
    let spendReservation: SpendReservation | null;
    try {
      spendReservation = await this.spendLimiter.enforceSpendLimit(prompt, options, startTime, promptPreview, this.router);
    } catch (err) {
      this.brainLogService.addLog({
        type: 'error',
        promptPreview,
        missionId: options.missionId,
        success: false,
        durationMs: Date.now() - startTime,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }

    await this.providerManager.getModelCatalogReady();
    this.router.setPerformanceMetrics(await this.performanceMetricsService.loadPerformanceMetrics());

    // Optionally consult llm-config for runtime preference to prefer free models
    const settings = await this.loadLlmSettings();

    const routingOptions = {
      task: prompt,
      maxTokens: options.maxTokens ?? 1024,
      estimatedPromptTokens: Math.ceil(((systemPrompt?.length ?? 0) + prompt.length) / 3.5),
      budget: options.budget,
      freeOnly: settings?.freeModelsOnly,
      optimizeFor: options.optimizeFor,
      inputFormat: options.inputFormat,
      outputFormat: options.outputFormat,
    };
    const eligibleCandidates = this.router.getCandidates(routingOptions);
    const session = routingSessionKey ? this.routingSessionManager.getRoutingSession(routingSessionKey) : undefined;
    const attemptedModelIds = new Set(session?.attemptedModelIds || []);
    // Also exclude models currently in cooldown from prior failures
    for (const candidate of eligibleCandidates) {
      const key = modelRoutingKey(candidate.model);
      if (this.modelCooldownManager.isModelInCooldown(key)) attemptedModelIds.add(key);
    }
    const attemptedThisCall = new Set<string>();
    const candidates = this.router.getCandidates({
      ...routingOptions,
      excludedModelIds: attemptedModelIds,
    });

    if (!candidates || candidates.length === 0) {
      if (routingSessionKey) {
        const attemptedEligibleModelCount = eligibleCandidates
          .filter((candidate) => attemptedModelIds.has(modelRoutingKey(candidate.model))).length;
        const reason = eligibleCandidates.length === 0
          ? 'No models are eligible under the current Brain settings'
          : `All ${eligibleCandidates.length} eligible models have already been tried`;
        if (spendReservation) this.spendGate.refund(spendReservation);
        const error = new Stage7Error(`${reason}${settings?.freeModelsOnly ? ' (free models only is enabled)' : ''}.`, 503, {
          code: BRAIN_MODEL_SELECTION_EXHAUSTED,
          eligibleModelCount: eligibleCandidates.length,
          attemptedModelCount: attemptedEligibleModelCount,
          freeModelsOnly: settings?.freeModelsOnly === true,
        });
        this.brainLogService.addLog({
          type: 'error',
          promptPreview,
          missionId: options.missionId,
          success: false,
          durationMs: Date.now() - startTime,
          error: error.message,
        });
        throw error;
      }
      const errMsg = 'No model available for the requested task under the current Brain settings. Ensure an eligible LLM provider is configured.';
      if (spendReservation) this.spendGate.refund(spendReservation);
      this.brainLogService.addLog({
        type: 'error',
        promptPreview,
        missionId: options.missionId,
        success: false,
        durationMs: Date.now() - startTime,
        error: errMsg,
      });
      throw new Error(errMsg);
    }

    let lastErr: unknown = null;
    let lastCandidate: { id: string; provider: string } | null = null;
    const reportedOpenCircuits = new Set<string>();
    const unavailableProviders = new Set<string>();
    let lastFailureWasLogged = false;
    const maxRetriesPerProvider = maxRetries;

    const messagesBase: CompletionRequest['messages'] = [];
    if (systemPrompt) messagesBase.push({ role: 'system', content: systemPrompt });
    messagesBase.push({ role: 'user', content: prompt });

    for (const candidate of candidates) {
      if (Date.now() >= completionDeadline) {
        lastErr = new Error('Brain completion deadline expired before the next eligible model could be attempted');
        break;
      }
      // Skip if there isn't enough time left to attempt this candidate at all.
      if (Date.now() + attemptCostMs > completionDeadline) {
        lastErr = new Error('Brain completion deadline did not leave enough time for the next eligible model attempt');
        break;
      }
      const routingKey = modelRoutingKey(candidate.model);
      const provider = this.providerManager.findProviderById(candidate.model.provider);
      if (!provider) {
        attemptedModelIds.add(routingKey);
        attemptedThisCall.add(routingKey);
        lastErr = new Error(`Provider '${candidate.model.provider}' is not registered`);
        logger.warn({ candidate }, 'Skipping candidate: provider not registered');
        continue;
      }
      if (!provider.isAvailable()) {
        attemptedModelIds.add(routingKey);
        attemptedThisCall.add(routingKey);
        lastErr = new Error(`Provider '${provider.id}' is not available`);
        logger.warn({ provider: provider.id }, 'Skipping candidate: provider not available');
        continue;
      }
      if (unavailableProviders.has(provider.id)) {
        attemptedModelIds.add(routingKey);
        attemptedThisCall.add(routingKey);
        continue;
      }

      const req: CompletionRequest = {
        model: candidate.model.id,
        messages: messagesBase,
        maxTokens: options.maxTokens ?? 1024,
        temperature: options.temperature,
        inputFormat: options.inputFormat,
        outputFormat: options.outputFormat,
      };

      const candidateStartTime = Date.now();
      logger.info({ provider: provider.id, model: candidate.model.id }, 'Dispatching completion (candidate)');
      lastCandidate = { id: candidate.model.id, provider: provider.id };
      const breaker = this.circuitBreakerManager.getOrCreateBreaker(provider.id);
      if (breaker.getState() === 'open') {
        attemptedModelIds.add(routingKey);
        attemptedThisCall.add(routingKey);
        const circuitError = new Error(
          `Provider temporarily unavailable after repeated failures. Retry in about ${Math.max(1, Math.ceil(breaker.getRemainingCooldownMs() / 1000))} seconds.`,
        );
        lastErr = circuitError;
        if (!reportedOpenCircuits.has(provider.id)) {
          this.brainLogService.addLog({
            type: 'error',
            model: candidate.model.id,
            provider: provider.id,
            promptPreview,
            missionId: options.missionId,
            success: false,
            durationMs: Date.now() - startTime,
            error: circuitError.message,
          });
          reportedOpenCircuits.add(provider.id);
          lastFailureWasLogged = true;
        }
        continue;
      }

      for (let attempt = 0; attempt < maxRetriesPerProvider; attempt++) {
        if (Date.now() >= completionDeadline) break;
        // Skip if there isn't enough time left to even start this attempt
        // (each attempt may take up to providerAttemptTimeoutMs).
        if (Date.now() + attemptCostMs > completionDeadline) break;
        try {
          attemptedModelIds.add(routingKey);
          attemptedThisCall.add(routingKey);
          const response: CompletionResponse = await withProviderTimeout(provider.complete(req));
          if (typeof response.content !== 'string' || response.content.trim().length === 0) {
            const emptyCompletionError = new Error('Provider returned an empty completion');
            lastErr = emptyCompletionError;
            lastFailureWasLogged = true;
            this.brainLogService.addLog({
              type: 'error',
              model: candidate.model.id,
              provider: provider.id,
              promptPreview,
              missionId: options.missionId,
              success: false,
              durationMs: Date.now() - startTime,
              error: emptyCompletionError.message,
            });
            await this.performanceMetricsService.recordPerformanceMetrics(
              candidate.model.id,
              provider.id,
              Date.now() - candidateStartTime,
              undefined,
              undefined,
              false,
              this.router,
            );
            break;
          }
          breaker.recordSuccess();
          // A success resets the model's failure streak so a later, unrelated
          // error starts from the base cooldown instead of an escalated one.
          this.modelCooldownManager.clearModelCooldown(routingKey);

          const result: CompletionResult = {
            content: response.content,
            model: response.model || candidate.model.id,
            provider: response.provider || provider.id,
            cached: false,
            tokensUsed: response.tokensUsed,
            requestId,
            reasoning: response.reasoning,
          };

          // estimate cost based on model's costPer1kTokens
          const estimatedCost = typeof response.tokensUsed === 'number' && typeof candidate.model.costPer1kTokens === 'number'
            ? (response.tokensUsed / 1000) * candidate.model.costPer1kTokens
            : undefined;

          // True the pre-call reservation up to the actual estimated cost
          // (fire-and-forget; a ledger failure never fails the completion).
          if (spendReservation) {
            this.spendGate.reconcile(spendReservation, estimatedCost);
          }

          this.brainLogService.addLog({
            type: 'completion',
            model: result.model,
            provider: result.provider,
            promptPreview,
            prompt,
            content: result.content,
            missionId: options.missionId,
            success: true,
            durationMs: Date.now() - startTime,
            tokensUsed: response.tokensUsed,
            estimatedCost,
          });

          // Update provider health in router
          this.updateProviderHealth(result.provider, true);
          // Keep failed candidates excluded, but allow a model that answered successfully to serve later turns.
          this.routingSessionManager.recordRoutingSessionAttempts(
            routingSessionKey,
            Array.from(attemptedThisCall).filter((attemptedModelId) => attemptedModelId !== routingKey),
          );

          // Record performance metrics
          await this.performanceMetricsService.recordPerformanceMetrics(result.model, result.provider, Date.now() - candidateStartTime, response.tokensUsed, estimatedCost, true, this.router);

          // Record request ID mapping for complaint tracking
          this.complaintTracker.recordRequestId(requestId, result.provider, result.model, routingSessionKey);

          if (!routingSessionKey) await this.cache.set(cacheKey, result);

          // if missionId provided, append a cost_estimate event to artifacts persistence
          try {
            const missionId = options.missionId;
            if (missionId) {
              const persistenceUrl = process.env.ARTIFACTS_URL || process.env.PERSISTENCE_URL || 'http://artifacts:4200';
              const event = {
                type: 'cost_estimate',
                timestamp: Date.now(),
                data: {
                  model: result.model,
                  provider: result.provider,
                  tokensUsed: response.tokensUsed,
                  estimatedCost,
                },
              };
              httpRequest(`${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}/events`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(event),
                timeoutMs: interServiceTimeoutMs(),
              }).catch((e) => logger.warn({ err: e instanceof Error ? e.message : String(e), missionId }, 'Failed to post cost event to artifacts'));
            }
          } catch (e) {
            logger.warn({ err: e instanceof Error ? e.message : String(e) }, 'Error while attempting to publish cost event');
          }
          return result;
        } catch (err) {
          lastErr = err;
          lastFailureWasLogged = false;
          const errMsg = err instanceof Error ? err.message : String(err);
          logger.warn({ provider: provider.id, model: candidate.model.id, attempt, err: errMsg }, 'Candidate attempt failed');

          // Model-specific errors: the specific model is invalid or misconfigured,
          // but other models on this provider may still work. Do NOT trip the
          // provider circuit breaker — just skip to the next candidate model.
          //
          // A 403 is scoped to the model in the common case: the model is
          // gated, unavailable, or not permitted for this account, while the
          // provider itself keeps working for every other model. Treating it
          // as provider-wide takes the whole provider's catalogue down with a
          // single unusable model, so only a denial that names neither the
          // model nor the endpoint is treated as provider-wide.
          const mentionsModel = /\bmodels?\b/i.test(errMsg);
          const isProviderAccessDenied = /\b403\b/.test(errMsg)
            && !mentionsModel
            && /(your (?:api )?key|your account|your organization|your org\b|this key|not authorized|unauthorized|api key .*(?:not|invalid)|not allowed to use|permission to use)/i.test(errMsg);
          const isModelSpecific = /is not found for API version|model .* does not exist|model .* not found/i.test(errMsg)
            || /\b(404)\b/.test(errMsg)
            || /\b(400)\b/.test(errMsg)
            || (/\b403\b/.test(errMsg) && !isProviderAccessDenied);
          // classify error: provider-key / quota issues vs transient vs rate-limit
          const isProviderFatal = /key limit exceeded|quota exceeded|no remaining credits|insufficient credits|credit balance is too low|credits? exhausted|payment required|invalid api key|incorrect api key|authentication|unauthorized|no route for that uri|object identifier is invalid|invalid account|invalid endpoint|unauthorized account/i.test(errMsg)
            || /\b(401|402)\b/.test(errMsg)
            || isProviderAccessDenied;
          // 429 / rate-limit / too-many-requests: move to the next candidate model
          // (which may be on the same provider or a different one) rather than retrying
          // the same model, since retrying would just hit the same rate limit.
          const isRateLimit = /\b(429)\b/.test(errMsg) || /rate ?limit|too many requests|throttl/i.test(errMsg);
          // Timeout: the provider took longer than the per-attempt ceiling.
          // Retrying the same model almost always re-hits the same timeout, so
          // skip to the next candidate immediately instead of wasting time.
          const isTimeout = /timed out after \d+ms/i.test(errMsg);
          if (isTimeout) {
            breaker.recordFailure();
            logger.warn({ provider: provider.id, model: candidate.model.id, err: errMsg }, 'Provider timed out - trying next candidate');
            this.brainLogService.addLog({
              type: 'error',
              model: candidate.model.id,
              provider: provider.id,
              promptPreview,
              missionId: options.missionId,
              success: false,
              durationMs: Date.now() - startTime,
              error: errMsg,
            });
            this.updateProviderHealth(provider.id, false);
            await this.performanceMetricsService.recordPerformanceMetrics(candidate.model.id, provider.id, Date.now() - candidateStartTime, undefined, undefined, false, this.router);
            // Keep the model in the routing session's attempted set so the next
            // turn rotates to a different eligible model instead of repeating
            // the same slow provider until the completion deadline expires. A
            // later routing session can still use this model.
            this.modelCooldownManager.recordModelCooldown(routingKey, errMsg, RATE_LIMIT_COOLDOWN_MS);
            break;
          }
          if (isProviderFatal) {
            unavailableProviders.add(provider.id);
            logger.error({ provider: provider.id, model: candidate.model.id, err: errMsg }, 'Provider configuration, credit, or quota error; skipping further attempts for this provider');
            try {
              this.circuitBreakerManager.trip(provider.id);
            } catch (e) {
              logger.warn({ e }, 'Failed to trip circuit-breaker for provider');
            }
            this.brainLogService.addLog({
              type: 'error',
              model: candidate.model.id,
              provider: provider.id,
              promptPreview,
              missionId: options.missionId,
              success: false,
              durationMs: Date.now() - startTime,
              error: errMsg,
              modelIssue: false,
            });
            this.updateProviderHealth(provider.id, false);
            await this.performanceMetricsService.recordPerformanceMetrics(candidate.model.id, provider.id, Date.now() - candidateStartTime, undefined, undefined, false, this.router);
            lastFailureWasLogged = true;
            break;
          }
          if (isModelSpecific) {
            // A model-level denial confirms the provider responded; it must not
            // contribute to provider-wide health or leave a half-open circuit.
            breaker.reset();
            // Model-specific error (e.g. 400 invalid argument, 403 model-gated, 404 not found).
            // Skip this model but keep the provider active so other models on this provider can still be tried.
            // Cooldown the model across routing sessions so it is not retried immediately.
            this.modelCooldownManager.recordModelCooldown(routingKey, errMsg, HARD_ERROR_COOLDOWN_MS);
            logger.warn({ provider: provider.id, model: candidate.model.id, err: errMsg }, 'Model-specific error - skipping to next candidate');
            this.brainLogService.addLog({
              type: 'error',
              model: candidate.model.id,
              provider: provider.id,
              promptPreview,
              missionId: options.missionId,
              success: false,
              durationMs: Date.now() - startTime,
              error: errMsg,
              modelIssue: true,
            });
            this.updateProviderHealth(provider.id, false);
            await this.performanceMetricsService.recordPerformanceMetrics(candidate.model.id, provider.id, Date.now() - candidateStartTime, undefined, undefined, false, this.router);
            lastFailureWasLogged = true;
            break;
          }
          if (isRateLimit) {
            // Rate-limited: do NOT retry the same model (backoff would just hit the
            // same limit). Move to the next candidate model immediately.
            // Cooldown the model across routing sessions so it is not retried immediately.
            this.modelCooldownManager.recordModelCooldown(routingKey, errMsg, RATE_LIMIT_COOLDOWN_MS);
            logger.warn({ provider: provider.id, model: candidate.model.id, err: errMsg }, 'Model rate-limited - trying next candidate');
            this.brainLogService.addLog({
              type: 'error',
              model: candidate.model.id,
              provider: provider.id,
              promptPreview,
              missionId: options.missionId,
              success: false,
              durationMs: Date.now() - startTime,
              error: errMsg,
            });
            this.updateProviderHealth(provider.id, false);
            await this.performanceMetricsService.recordPerformanceMetrics(candidate.model.id, provider.id, Date.now() - candidateStartTime, undefined, undefined, false, this.router);
            lastFailureWasLogged = true;
            // Keep the model in the routing session's attempted set so the next
            // turn rotates to a different eligible model rather than retrying a
            // rate-limited provider until the completion deadline expires.
            break;
          }

          // transient: backoff a little then retry this provider (if attempts remain)
          breaker.recordFailure();
          if (attempt < maxRetriesPerProvider - 1) {
            const backoffMs = 250 * (attempt + 1);
            await new Promise((res) => setTimeout(res, backoffMs));
            continue;
          }

          // exhausted attempts for this candidate; log and try next candidate
          await this.performanceMetricsService.recordPerformanceMetrics(candidate.model.id, provider.id, Date.now() - candidateStartTime, undefined, undefined, false, this.router);
          this.brainLogService.addLog({
            type: 'error',
            model: candidate.model.id,
            provider: provider.id,
            promptPreview,
            missionId: options.missionId,
            success: false,
            durationMs: Date.now() - startTime,
            error: errMsg,
          });
          lastFailureWasLogged = true;
          break;
        }
      }
    }

    const finalErrMsg = lastErr instanceof Error ? lastErr.message : String(lastErr || 'All providers failed');

    const finalModel = lastCandidate?.id;
    const finalProvider = lastCandidate?.provider;

    if (!lastFailureWasLogged) {
      this.brainLogService.addLog({
        type: 'error',
        model: finalModel,
        provider: finalProvider,
        promptPreview,
        missionId: options.missionId,
        success: false,
        durationMs: Date.now() - startTime,
        error: finalErrMsg,
      });
    }
    if (routingSessionKey) {
      this.routingSessionManager.recordRoutingSessionAttempts(routingSessionKey, attemptedModelIds);
      const attemptedEligibleModelCount = eligibleCandidates
        .filter((candidate) => attemptedModelIds.has(modelRoutingKey(candidate.model))).length;
      const remainingModelCount = eligibleCandidates.length - attemptedEligibleModelCount;
      const code = remainingModelCount === 0
        ? BRAIN_MODEL_SELECTION_EXHAUSTED
        : BRAIN_MODEL_SELECTION_RETRY;
      const message = remainingModelCount === 0
        ? `Every eligible model was attempted or unavailable, but none completed the request. Last provider error: ${finalErrMsg}`
        : `Brain could not complete the request yet; ${remainingModelCount} eligible model(s) remain untried. Last provider error: ${finalErrMsg}`;
      // While eligible models remain, this call is a routing decision and not a
      // verdict: the caller retries, the routing session hands it a model that
      // has not been tried yet, and the next call gets a fresh deadline. Only
      // an exhausted model set is reported as a terminal failure.
      if (spendReservation) this.spendGate.refund(spendReservation);
      throw new Stage7Error(message, 503, {
        code,
        eligibleModelCount: eligibleCandidates.length,
        attemptedModelCount: attemptedEligibleModelCount,
        remainingModelCount,
        freeModelsOnly: settings?.freeModelsOnly === true,
        deadlineExpired: Date.now() >= completionDeadline,
      });
    }
    if (spendReservation) this.spendGate.refund(spendReservation);
    throw new Error(finalErrMsg);
  }

  private async loadLlmSettings(): Promise<{ freeModelsOnly: boolean } | null> {
    try {
      const now = Date.now();
      if (this.llmSettingsCache && now - this.llmSettingsCache.fetchedAt < this.LLMS_SETTINGS_TTL_MS) {
        return { freeModelsOnly: this.llmSettingsCache.freeModelsOnly };
      }
      const persistenceUrl = process.env.ARTIFACTS_URL || process.env.PERSISTENCE_URL || 'http://artifacts:4200';
      const res = await httpRequest(`${persistenceUrl}/api/artifacts/documents/llm-config`, { method: 'GET', timeoutMs: interServiceTimeoutMs() });
      if (!res.ok) {
        // A missing or unreachable llm-config means the "free models only"
        // preference is unknown. Say so, instead of silently routing to paid
        // models while the operator believes the restriction is active.
        if (res.status === 404) {
          logger.warn('llm-config not found; model selection is not restricted to free models');
        } else {
          logger.warn({ status: res.status }, 'Failed to read llm-config; model selection is not restricted to free models');
        }
        return null;
      }
      const doc = await res.json() as { id?: string; tenantId?: string; collection?: string; data?: Record<string, unknown> };
      const free = !!(doc.data && typeof doc.data.freeModelsOnly === 'boolean' ? doc.data.freeModelsOnly : false);
      this.llmSettingsCache = { freeModelsOnly: free, fetchedAt: now };
      return { freeModelsOnly: free };
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Failed to load llm-config from artifacts');
      return null;
    }
  }
}
