import { ModelRouter, ModelDefinition } from './ModelRouter';
import { SemanticCache } from './SemanticCache';
import { ContextManager } from './ContextManager';
import { StructuredOutputSampler } from './StructuredOutputSampler';
import { z } from 'zod';
import { logger } from '../utils/logger';
import { buildProviderRegistry } from '../providers/registry';
import { LLMProvider, CompletionRequest, CompletionResponse } from '../providers/Provider';
import { CircuitBreaker } from '../utils/circuitBreaker';
import * as crypto from 'crypto';
import {
  BRAIN_MODEL_SELECTION_EXHAUSTED,
  BRAIN_MODEL_SELECTION_RETRY,
} from '@stage7/shared';
import { Stage7Error, httpRequest, interServiceTimeoutMs, spendLimitsSettings } from '@stage7/shared';
import { providerTimeoutMs } from '../utils/providerFetch';
import { EntityMemoryStore } from './EntityMemoryStore';
import { SpendGate, SpendLimitReachedError, getSpendGate } from './SpendGate';
import type { SpendReservation } from './SpendGate';
import { BrainServiceFacade } from './modules/BrainServiceFacade';

export interface CompletionOptions {
  schema?: z.ZodSchema;
  maxTokens?: number;
  budget?: number;
  systemPrompt?: string;
  temperature?: number;
  missionId?: string;
  optimizeFor?: 'cost' | 'speed' | 'accuracy' | 'creativity' | 'balanced';
  routingSessionId?: string;
  entityId?: string;
  assistantId?: string;
  tenantId?: string;
  /** Attribution for per-user spend limits; unresolved callers fall to the system bucket. */
  userId?: string;
  /** The tool-executor run this completion belongs to (OD-35 D8 trace correlation). */
  executionId?: string;
  inputFormat?: string;
  outputFormat?: string;
}

export interface CompletionResult {
  content: string;
  model: string;
  provider: string;
  cached: boolean;
  tokensUsed?: number;
  requestId: string;
  reasoning?: string;
}

export interface BrainLogEntry {
  timestamp: string;
  type: 'completion' | 'cache_hit' | 'error';
  model?: string;
  provider?: string;
  promptPreview?: string;
  prompt?: string;
  content?: string;
  missionId?: string;
  success: boolean;
  durationMs?: number;
  error?: string;
  tokensUsed?: number;
  estimatedCost?: number;
  modelIssue?: boolean;
  optimizeFor?: 'cost' | 'speed' | 'accuracy' | 'creativity' | 'balanced';
}

export interface ModelPerformanceMetrics {
  model: string;
  provider: string;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  totalLatencyMs: number;
  totalTokensUsed: number;
  totalCost: number;
  avgLatencyMs: number;
  successRate: number;
  avgCostPerRequest: number;
  costRequests?: number;
  complaintCount: number;
  complaintRate: number;
  lastUpdated: number;
}

export class BrainService {
  private facade: BrainServiceFacade;

  constructor() {
    this.facade = new BrainServiceFacade();
  }

  async initialize(): Promise<void> {
    await this.facade.initialize();
  }

  listProviders(): Array<{ id: string; name: string; hasApiKey: boolean; openAICompatible: boolean }> {
    return this.facade.listProviders();
  }

  registerModel(model: ModelDefinition): void {
    this.facade.registerModel(model);
  }

  listAvailableModels(): ModelDefinition[] {
    return this.facade.listAvailableModels();
  }

  async complete(prompt: string, options: CompletionOptions = {}): Promise<CompletionResult> {
    return this.facade.complete(prompt, options);
  }

  validateStructuredOutput<T>(schema: z.ZodSchema, data: unknown): T {
    return this.facade.validateStructuredOutput(schema, data);
  }

  getCacheStats() {
    return this.facade.getCacheStats();
  }

  resetCircuitBreakers(): void {
    this.facade.resetCircuitBreakers();
  }

  getCircuitBreakerStats(): Array<{ provider: string; state: string; failures: number }> {
    return this.facade.getCircuitBreakerStats();
  }

  getLogs(): BrainLogEntry[] {
    return this.facade.getLogs();
  }

  async recordComplaint(requestId: string): Promise<boolean> {
    return this.facade.recordComplaint(requestId);
  }

  async embeddingCandidate(): Promise<{ provider: LLMProvider; modelId: string } | null> {
    return this.facade.embeddingCandidate();
  }

  async getPerformanceMetrics(): Promise<ModelPerformanceMetrics[]> {
    return this.facade.getPerformanceMetrics();
  }

  async getPerformanceMetricsForModel(model: string, provider: string): Promise<ModelPerformanceMetrics | undefined> {
    return this.facade.getPerformanceMetricsForModel(model, provider);
  }

  async clearPerformanceMetrics(): Promise<void> {
    return this.facade.clearPerformanceMetrics();
  }
}
