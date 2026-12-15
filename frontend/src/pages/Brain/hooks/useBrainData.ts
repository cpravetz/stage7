import { useEffect, useMemo, useState } from 'react';
import { fetchJSON } from '../../../utils/api';
import { useFeedStore } from '../../../stores/feedStore';
import type { BrainLogEntry } from '../utils/brainHelpers';
import { LOGS_POLL_INTERVAL, mergeLogs, computeProviderCallCounts, computeLogCounts } from '../utils/brainHelpers';

export interface CacheStats {
  hits: number;
  misses: number;
}

export interface CircuitBreaker {
  provider: string;
  state: string;
  failures: number;
}

export interface UseBrainDataReturn {
  cacheStats: CacheStats | null;
  circuitBreakers: CircuitBreaker[];
  serviceLogs: BrainLogEntry[];
  serviceLogsLoading: boolean;
  combinedLogs: BrainLogEntry[];
  providerCallCounts: Record<string, { total: number; failures: number }>;
  errorCount: number;
  completionCount: number;
  cacheHitCount: number;
  loadStats: () => void;
  loadServiceLogs: () => void;
}

export const useBrainData = (): UseBrainDataReturn => {
  const feedEvents = useFeedStore((s) => s.events);

  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);
  const [circuitBreakers, setCircuitBreakers] = useState<CircuitBreaker[]>([]);
  const [serviceLogs, setServiceLogs] = useState<BrainLogEntry[]>([]);
  const [serviceLogsLoading, setServiceLogsLoading] = useState(true);

  const brainErrorEvents = useMemo(
    () => feedEvents.filter((e) => e.type === 'brain_error'),
    [feedEvents]
  );

  const feedLogs: BrainLogEntry[] = useMemo(
    () =>
      brainErrorEvents.map((e) => ({
        timestamp: new Date(e.timestamp).toISOString(),
        type: 'error' as const,
        provider: (e.metadata?.provider as string) || undefined,
        model: (e.metadata?.model as string) || undefined,
        promptPreview: (e.metadata?.promptPreview as string) || undefined,
        prompt: (e.metadata?.prompt as string) || undefined,
        content: (e.metadata?.content as string) || undefined,
        success: false,
        error: (e.metadata?.error as string) || e.message,
        missionId: e.missionId,
      })),
    [brainErrorEvents]
  );

  const combinedLogs = useMemo(
    () => mergeLogs(feedLogs, serviceLogs),
    [feedLogs, serviceLogs]
  );

  const providerCallCounts = useMemo(
    () => computeProviderCallCounts(combinedLogs),
    [combinedLogs]
  );

  const { errorCount, completionCount, cacheHitCount } = useMemo(
    () => computeLogCounts(combinedLogs),
    [combinedLogs]
  );

  const loadStats = () => {
    fetchJSON<CacheStats>('/api/brain/cache/stats')
      .then(setCacheStats)
      .catch(() => {});
    fetchJSON<CircuitBreaker[]>('/api/brain/circuit-breakers')
      .then(setCircuitBreakers)
      .catch(() => {});
  };

  const loadServiceLogs = () => {
    setServiceLogsLoading(true);
    fetchJSON<BrainLogEntry[]>('/api/brain/logs')
      .then((data) => setServiceLogs(data || []))
      .catch(() => setServiceLogs([]))
      .finally(() => setServiceLogsLoading(false));
  };

  useEffect(() => {
    loadStats();
    loadServiceLogs();
    const interval = setInterval(() => {
      loadStats();
      loadServiceLogs();
    }, LOGS_POLL_INTERVAL);
    return () => clearInterval(interval);
  }, []);

  return {
    cacheStats,
    circuitBreakers,
    serviceLogs,
    serviceLogsLoading,
    combinedLogs,
    providerCallCounts,
    errorCount,
    completionCount,
    cacheHitCount,
    loadStats,
    loadServiceLogs,
  };
};
