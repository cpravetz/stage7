import * as crypto from 'crypto';
import { Stage7Error, httpRequest, interServiceTimeoutMs } from '@stage7/shared';
import { ModelRouter } from '../ModelRouter';
import { SemanticCache } from '../SemanticCache';
import { ContextManager } from '../ContextManager';
import { EntityMemoryStore } from '../EntityMemoryStore';
import { getSpendGate } from '../SpendGate';
import type { CompletionOptions, CompletionResult } from '../BrainService';
import type { LLMProvider } from '../../providers/Provider';
import { logger } from '../../utils/logger';
import { providerAttemptTimeoutMs, providerTimeoutMs, withProviderTimeout } from './completion-engine/timeouts';
import { ProviderManager } from './ProviderManager';
import { CircuitBreakerManager } from './CircuitBreakerManager';
import { ModelCooldownManager } from './ModelCooldownManager';
import { RoutingSessionManager } from './RoutingSessionManager';
import { SpendLimiter } from './SpendLimiter';
import { PerformanceMetricsService } from './PerformanceMetricsService';
import { BrainLogService } from './BrainLogService';
import { ComplaintTracker } from './ComplaintTracker';
import { EmbeddingCandidateFinder } from './EmbeddingCandidateFinder';
import { CompletionAttemptContext } from './completion-engine/CompletionAttemptContext';
import { buildCacheKey, buildRoutingSessionKey, buildMessages, buildRoutingOptions } from './completion-engine/request-building';
import { enforceSpendLimit } from './completion-engine/spend-usage';
import { ProviderRouter } from './completion-engine/provider-routing';
import { publishCostEvent } from './completion-engine/response-processing';

export { providerAttemptTimeoutMs, withProviderTimeout };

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
  private readonly spendGate = getSpendGate();
  private readonly providerRouter: ProviderRouter;
  private llmSettingsCache: { freeModelsOnly: boolean; fetchedAt: number } | null = null;
  private readonly LLMS_SETTINGS_TTL_MS = 30000;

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
    this.providerRouter = new ProviderRouter(
      this.router,
      this.providerManager,
      this.circuitBreakerManager,
      this.modelCooldownManager,
      this.routingSessionManager,
    );
  }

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

  private runServices() {
    return {
      spendLimiter: this.spendLimiter,
      spendGate: this.spendGate,
      performanceMetricsService: this.performanceMetricsService,
      brainLogService: this.brainLogService,
      complaintTracker: this.complaintTracker,
      cache: this.cache,
      updateProviderHealth: (provider: string, success: boolean) => this.updateProviderHealth(provider, success),
      recordRoutingSessionAttempts: (sessionId: string | undefined, modelIds: Iterable<string>) =>
        this.routingSessionManager.recordRoutingSessionAttempts(sessionId, modelIds),
    };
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
    const attemptCostMs = Math.min(attemptTimeout, providerTimeoutMs());
    const configuredDeadline = Number(process.env.BRAIN_COMPLETION_DEADLINE_MS);
    const defaultDeadline = Math.max(attemptTimeout, Math.min(attemptTimeout * 3, 900000));
    const completionDeadline = startTime + (Number.isFinite(configuredDeadline) && configuredDeadline > 0 ? configuredDeadline : defaultDeadline);
    const promptPreview = prompt.slice(0, 120);

    const cacheKey = buildCacheKey(prompt, systemPrompt, options);
    const routingSessionKey = buildRoutingSessionKey(options);
    const messagesBase = buildMessages(systemPrompt, prompt);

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
      if (cachedResult.requestId) {
        this.complaintTracker.recordRequestId(cachedResult.requestId, cachedResult.provider, cachedResult.model);
      }
      return { ...cachedResult, cached: true };
    }

    const ctx = new CompletionAttemptContext({
      prompt,
      options,
      startTime,
      promptPreview,
      systemPrompt,
      requestId,
      attemptTimeout,
      attemptCostMs,
      completionDeadline,
      cacheKey,
      routingSessionKey,
      messagesBase,
    });

    await enforceSpendLimit(ctx, { spendLimiter: this.spendLimiter, brainLogService: this.brainLogService }, this.router);

    await this.providerManager.getModelCatalogReady();
    this.router.setPerformanceMetrics(await this.performanceMetricsService.loadPerformanceMetrics());
    ctx.settings = await this.loadLlmSettings();
    ctx.routingOptions = buildRoutingOptions(prompt, systemPrompt, options, ctx.settings?.freeModelsOnly);

    const eligibleCandidates = this.router.getCandidates(ctx.routingOptions);
    ctx.eligibleCandidates = eligibleCandidates.map((c) => ({ model: c.model, score: c.score }));

    const result = await this.providerRouter.run(ctx, this.runServices());
    await publishCostEvent(options, result, result.tokensUsed, undefined);
    return result;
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
