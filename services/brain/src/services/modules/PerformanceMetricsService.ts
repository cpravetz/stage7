import { ModelRouter } from '../ModelRouter';
import { httpRequest, interServiceTimeoutMs } from '@stage7/shared';
import { logger } from '../../utils/logger';

export const PERFORMANCE_CACHE_TTL_MS = 30000; // 30 seconds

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

export class PerformanceMetricsService {
  // Performance tracking - persisted to artifacts service
  private performanceMetricsCache: Map<string, ModelPerformanceMetrics> | null = null;
  private performanceCacheFetchedAt: number = 0;

  private getArtifactsUrl(): string {
    return process.env.ARTIFACTS_URL || process.env.PERSISTENCE_URL || 'http://artifacts:4200';
  }

  async loadPerformanceMetrics(): Promise<Map<string, ModelPerformanceMetrics>> {
    const now = Date.now();
    if (this.performanceMetricsCache && now - this.performanceCacheFetchedAt < PERFORMANCE_CACHE_TTL_MS) {
      return this.performanceMetricsCache;
    }
    try {
      const persistenceUrl = this.getArtifactsUrl();
      const res = await httpRequest(`${persistenceUrl}/api/artifacts/brain/performance-metrics`, { method: 'GET', timeoutMs: interServiceTimeoutMs() });
      if (!res.ok) {
        this.performanceMetricsCache = new Map();
        this.performanceCacheFetchedAt = now;
        return this.performanceMetricsCache;
      }
      const doc = await res.json() as { metrics?: Array<Partial<ModelPerformanceMetrics>> };
      const metricsMap = new Map<string, ModelPerformanceMetrics>();
      if (Array.isArray(doc.metrics)) {
        for (const value of doc.metrics) {
          const m = value;
          const totalRequests = m.totalRequests || 0;
          const complaintCount = m.complaintCount || 0;
          metricsMap.set(`${m.provider || ''}:${m.model || ''}`, {
            model: m.model || '',
            provider: m.provider || '',
            totalRequests,
            successfulRequests: m.successfulRequests || 0,
            failedRequests: m.failedRequests || 0,
            totalLatencyMs: m.totalLatencyMs || 0,
            totalTokensUsed: m.totalTokensUsed || 0,
            totalCost: m.totalCost || 0,
            avgLatencyMs: m.avgLatencyMs || 0,
            successRate: m.successRate || 0,
            avgCostPerRequest: m.avgCostPerRequest || 0,
            costRequests: m.costRequests || 0,
            complaintCount,
            complaintRate: Math.max(0, Math.min(1, complaintCount / Math.max(totalRequests, 1))),
            lastUpdated: m.lastUpdated || now,
          });
        }
      }
      this.performanceMetricsCache = metricsMap;
      this.performanceCacheFetchedAt = now;
      return metricsMap;
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Failed to load performance metrics from artifacts');
      this.performanceMetricsCache = new Map();
      this.performanceCacheFetchedAt = now;
      return this.performanceMetricsCache;
    }
  }

  async savePerformanceMetric(
    metric: ModelPerformanceMetrics,
    required?: boolean,
  ): Promise<void> {
    try {
      const persistenceUrl = this.getArtifactsUrl();
      const response = await httpRequest(`${persistenceUrl}/api/artifacts/brain/performance-metrics`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(metric),
        timeoutMs: interServiceTimeoutMs(),
      });
      if (!response.ok) {
        const details = await response.text();
        throw new Error(`Artifacts returned HTTP ${response.status}: ${details.slice(0, 300)}`);
      }
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to persist Brain model performance metrics',
      );
      if (required) throw err;
    }
  }

  async recordPerformanceMetrics(model: string, provider: string, latencyMs: number, tokensUsed: number | undefined, cost: number | undefined, success: boolean, router: ModelRouter): Promise<void> {
    const key = `${provider}:${model}`;
    const now = Date.now();
    const metricsMap = await this.loadPerformanceMetrics();
    let metrics = metricsMap.get(key);

    if (!metrics) {
      metrics = {
        model,
        provider,
        totalRequests: 0,
        successfulRequests: 0,
        failedRequests: 0,
        totalLatencyMs: 0,
        totalTokensUsed: 0,
        totalCost: 0,
        avgLatencyMs: 0,
        successRate: 0,
        avgCostPerRequest: 0,
        costRequests: 0,
        complaintCount: 0,
        complaintRate: 0,
        lastUpdated: now,
      };
      metricsMap.set(key, metrics);
    }

    metrics.totalRequests++;
    metrics.totalLatencyMs += latencyMs;
    metrics.avgLatencyMs = metrics.totalLatencyMs / metrics.totalRequests;

    if (tokensUsed) {
      metrics.totalTokensUsed += tokensUsed;
    }
    if (cost !== undefined) {
      const priorCostRequests = metrics.costRequests
        ?? (metrics.totalCost > 0 ? metrics.totalRequests - 1 : 0);
      metrics.totalCost += cost;
      metrics.costRequests = priorCostRequests + 1;
      metrics.avgCostPerRequest = metrics.totalCost / metrics.costRequests;
    }

    if (success) {
      metrics.successfulRequests++;
    } else {
      metrics.failedRequests++;
    }
    metrics.successRate = metrics.successfulRequests / metrics.totalRequests;
    metrics.complaintRate = Math.max(
      0,
      Math.min(1, metrics.complaintCount / Math.max(metrics.totalRequests, 1)),
    );
    metrics.lastUpdated = now;

    await this.savePerformanceMetric(metrics);
    // Update local cache
    this.performanceMetricsCache = metricsMap;
    router.setPerformanceMetrics(metricsMap);
  }

  async getPerformanceMetrics(): Promise<ModelPerformanceMetrics[]> {
    const metricsMap = await this.loadPerformanceMetrics();
    return Array.from(metricsMap.values())
      .sort((a, b) => b.totalRequests - a.totalRequests);
  }

  async getPerformanceMetricsForModel(model: string, provider: string): Promise<ModelPerformanceMetrics | undefined> {
    const metricsMap = await this.loadPerformanceMetrics();
    return metricsMap.get(`${provider}:${model}`);
  }

  async clearPerformanceMetrics(): Promise<void> {
    const emptyMap = new Map<string, ModelPerformanceMetrics>();
    const persistenceUrl = this.getArtifactsUrl();
    const response = await httpRequest(`${persistenceUrl}/api/artifacts/brain/performance-metrics`, {
      method: 'DELETE',
      timeoutMs: interServiceTimeoutMs(),
    });
    if (!response.ok) {
      const details = await response.text();
      throw new Error(`Artifacts returned HTTP ${response.status}: ${details.slice(0, 300)}`);
    }
    this.performanceMetricsCache = emptyMap;
    this.performanceCacheFetchedAt = 0;
  }
}
