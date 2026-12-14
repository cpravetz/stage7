import { ModelRouter, ModelDefinition } from '../ModelRouter';
import { SemanticCache } from '../SemanticCache';
import { ContextManager } from '../ContextManager';
import { StructuredOutputSampler } from '../StructuredOutputSampler';
import { EntityMemoryStore } from '../EntityMemoryStore';
import { z } from 'zod';
import { LLMProvider } from '../../providers/Provider';
import {
  CompletionOptions,
  CompletionResult,
  BrainLogEntry,
  ModelPerformanceMetrics,
} from '../BrainService';
import { ProviderManager } from './ProviderManager';
import { CircuitBreakerManager } from './CircuitBreakerManager';
import { ModelCooldownManager } from './ModelCooldownManager';
import { RoutingSessionManager } from './RoutingSessionManager';
import { SpendLimiter } from './SpendLimiter';
import { PerformanceMetricsService } from './PerformanceMetricsService';
import { BrainLogService } from './BrainLogService';
import { ComplaintTracker } from './ComplaintTracker';
import { EmbeddingCandidateFinder } from './EmbeddingCandidateFinder';
import { CompletionEngine } from './CompletionEngine';
import { buildProviderRegistry } from '../../providers/registry';
import { logger } from '../../utils/logger';

export class BrainServiceFacade {
  private readonly router: ModelRouter;
  private readonly cache: SemanticCache;
  private readonly context: ContextManager;
  private readonly structuredOutputSampler: StructuredOutputSampler;
  private readonly entityMemoryStore: EntityMemoryStore;
  private readonly providerManager: ProviderManager;
  private readonly circuitBreakerManager: CircuitBreakerManager;
  private readonly modelCooldownManager: ModelCooldownManager;
  private readonly routingSessionManager: RoutingSessionManager;
  private readonly spendLimiter: SpendLimiter;
  private readonly performanceMetricsService: PerformanceMetricsService;
  private readonly brainLogService: BrainLogService;
  private readonly complaintTracker: ComplaintTracker;
  private readonly embeddingCandidateFinder: EmbeddingCandidateFinder;
  private readonly completionEngine: CompletionEngine;

  constructor() {
    this.router = new ModelRouter();
    this.cache = SemanticCache.getInstance();
    this.context = new ContextManager();
    this.structuredOutputSampler = new StructuredOutputSampler(z.object({}));
    this.entityMemoryStore = EntityMemoryStore.getInstance();

    const providers = buildProviderRegistry();
    const defaultThreshold = Number(process.env.BRAIN_CIRCUIT_THRESHOLD) || 8;
    const defaultCooldown = Number(process.env.BRAIN_CIRCUIT_COOLDOWN_MS) || 60000;

    this.providerManager = new ProviderManager(providers, this.router);
    this.circuitBreakerManager = new CircuitBreakerManager(providers, defaultThreshold, defaultCooldown);
    this.modelCooldownManager = new ModelCooldownManager();
    this.routingSessionManager = new RoutingSessionManager();
    this.spendLimiter = new SpendLimiter();
    this.performanceMetricsService = new PerformanceMetricsService();
    this.brainLogService = new BrainLogService();
    this.complaintTracker = new ComplaintTracker();
    this.embeddingCandidateFinder = new EmbeddingCandidateFinder(providers);

    this.completionEngine = new CompletionEngine({
      router: this.router,
      cache: this.cache,
      context: this.context,
      providerManager: this.providerManager,
      circuitBreakerManager: this.circuitBreakerManager,
      modelCooldownManager: this.modelCooldownManager,
      routingSessionManager: this.routingSessionManager,
      spendLimiter: this.spendLimiter,
      performanceMetricsService: this.performanceMetricsService,
      brainLogService: this.brainLogService,
      complaintTracker: this.complaintTracker,
      embeddingCandidateFinder: this.embeddingCandidateFinder,
    });
  }

  async initialize(): Promise<void> {
    await Promise.all([
      this.providerManager.getModelCatalogReady(),
      this.performanceMetricsService.loadPerformanceMetrics(),
      this.brainLogService.loadBrainLog(),
    ]);
    this.router.setPerformanceMetrics(await this.performanceMetricsService.loadPerformanceMetrics());
    logger.info('BrainServiceFacade initialized with persisted history and metrics');
  }

  listProviders(): Array<{ id: string; name: string; hasApiKey: boolean; openAICompatible: boolean }> {
    return this.providerManager.listProviders();
  }

  registerModel(model: ModelDefinition): void {
    this.router.registerModel(model);
  }

  listAvailableModels(): ModelDefinition[] {
    return this.router.listModels();
  }

  async complete(prompt: string, options: CompletionOptions = {}): Promise<CompletionResult> {
    return this.completionEngine.complete(prompt, options);
  }

  validateStructuredOutput<T>(schema: z.ZodSchema, data: unknown): T {
    const sampler = new StructuredOutputSampler(schema);
    return sampler.validate<T>(data);
  }

  getCacheStats() {
    return this.cache.stats();
  }

  resetCircuitBreakers(): void {
    this.circuitBreakerManager.resetAll();
  }

  getCircuitBreakerStats(): Array<{ provider: string; state: string; failures: number }> {
    return this.circuitBreakerManager.getStats();
  }

  getLogs(): BrainLogEntry[] {
    return this.brainLogService.getLogs();
  }

  async recordComplaint(requestId: string): Promise<boolean> {
    return this.complaintTracker.recordComplaint(
      requestId,
      this.performanceMetricsService,
      this.router,
      this.routingSessionManager,
    );
  }

  async embeddingCandidate(): Promise<{ provider: LLMProvider; modelId: string } | null> {
    return this.completionEngine.embeddingCandidate();
  }

  async getPerformanceMetrics(): Promise<ModelPerformanceMetrics[]> {
    return this.performanceMetricsService.getPerformanceMetrics();
  }

  async getPerformanceMetricsForModel(model: string, provider: string): Promise<ModelPerformanceMetrics | undefined> {
    return this.performanceMetricsService.getPerformanceMetricsForModel(model, provider);
  }

  async clearPerformanceMetrics(): Promise<void> {
    await this.performanceMetricsService.clearPerformanceMetrics();
    this.router.setPerformanceMetrics(new Map());
  }
}
