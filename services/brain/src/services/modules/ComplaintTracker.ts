import { ModelRouter } from '../ModelRouter';
import { PerformanceMetricsService } from './PerformanceMetricsService';
import { RoutingSessionManager } from './RoutingSessionManager';
import { logger } from '../../utils/logger';

export interface RequestIdMapping {
  provider: string;
  model: string;
  complaintRecorded?: boolean;
  routingSessionKey?: string;
}

export class ComplaintTracker {
  private requestIdMap = new Map<string, RequestIdMapping>();

  recordRequestId(requestId: string, provider: string, model: string, routingSessionKey?: string): void {
    this.requestIdMap.set(requestId, { provider, model, routingSessionKey });
  }

  async recordComplaint(
    requestId: string,
    performanceMetricsService: PerformanceMetricsService,
    router: ModelRouter,
    routingSessionManager: RoutingSessionManager,
  ): Promise<boolean> {
    const mapping = this.requestIdMap.get(requestId);
    if (!mapping) {
      logger.warn({ requestId }, 'Complaint received for unknown requestId');
      return false;
    }
    if (mapping.complaintRecorded) return true;

    const currentMetrics = await performanceMetricsService.loadPerformanceMetrics();
    const metrics = new Map(
      Array.from(currentMetrics, ([key, value]) => [key, { ...value }] as const),
    );
    const key = `${mapping.provider}:${mapping.model}`;
    const existing = metrics.get(key);
    const complaintCount = (existing?.complaintCount || 0) + 1;
    const updatedMetric = {
      model: mapping.model,
      provider: mapping.provider,
      totalRequests: existing?.totalRequests ?? 0,
      successfulRequests: existing?.successfulRequests ?? 0,
      failedRequests: existing?.failedRequests ?? 0,
      totalLatencyMs: existing?.totalLatencyMs ?? 0,
      totalTokensUsed: existing?.totalTokensUsed ?? 0,
      totalCost: existing?.totalCost ?? 0,
      avgLatencyMs: existing?.avgLatencyMs ?? 0,
      successRate: existing?.successRate ?? 0,
      avgCostPerRequest: existing?.avgCostPerRequest ?? 0,
      costRequests: existing?.costRequests ?? 0,
      complaintCount,
      complaintRate: Math.max(
        0,
        Math.min(1, complaintCount / Math.max(existing?.totalRequests ?? 0, 1)),
      ),
      lastUpdated: Date.now(),
    };
    metrics.set(key, updatedMetric);

    await performanceMetricsService.savePerformanceMetric(updatedMetric, true);
    mapping.complaintRecorded = true;
    currentMetrics.set(key, updatedMetric);
    router.setPerformanceMetrics(metrics);
    // A rejected answer is a reason to try a different model, not to repeat
    // the same one. Mark the model as attempted for the routing session that
    // produced it so the next turn of that session routes to an eligible model
    // that has not been tried yet.
    if (mapping.routingSessionKey) {
      routingSessionManager.recordRoutingSessionAttempts(mapping.routingSessionKey, [`${mapping.provider}:${mapping.model}`]);
      logger.info({ provider: mapping.provider, model: mapping.model, routingSessionKey: mapping.routingSessionKey }, 'Complained model excluded from its routing session');
    }
    return true;
  }
}
