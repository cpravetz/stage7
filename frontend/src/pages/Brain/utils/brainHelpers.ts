export interface BrainLogEntry {
  timestamp: string;
  type: 'completion' | 'cache_hit' | 'error';
  provider?: string;
  model?: string;
  promptPreview?: string;
  prompt?: string;
  content?: string;
  success: boolean;
  durationMs?: number;
  error?: string;
  tokensUsed?: number;
  estimatedCost?: number;
  missionId?: string;
}

export const LOGS_POLL_INTERVAL = 30000;
export const PAGE_SIZE = 25;

export const formatDuration = (ms?: number): string => {
  if (!ms) return '';
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  if (m < 60) return rs ? `${m}m ${rs}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
};

export const getStatusBadgeClass = (type: BrainLogEntry['type']): string => {
  switch (type) {
    case 'error':
      return 'failed';
    case 'cache_hit':
      return 'idle';
    default:
      return 'completed';
  }
};

export const getStatusLabel = (type: BrainLogEntry['type']): string => {
  switch (type) {
    case 'error':
      return 'Error';
    case 'cache_hit':
      return 'Cache Hit';
    default:
      return 'OK';
  }
};

export const getCircuitBreakerBadgeClass = (state: string): string => {
  switch (state) {
    case 'closed':
      return 'running';
    case 'open':
      return 'failed';
    default:
      return 'pending';
  }
};

export const getCircuitBreakerLabel = (state: string): string => {
  switch (state) {
    case 'closed':
      return 'On-line';
    case 'open':
      return 'off-line';
    case 'half':
      return 'Intermittent';
    default:
      return state;
  }
};

export const mergeLogs = (
  feedLogs: BrainLogEntry[],
  serviceLogs: BrainLogEntry[]
): BrainLogEntry[] => {
  return [...feedLogs, ...serviceLogs].sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
  );
};

export const computeProviderCallCounts = (
  logs: BrainLogEntry[]
): Record<string, { total: number; failures: number }> => {
  const counts: Record<string, { total: number; failures: number }> = {};
  logs.forEach((l) => {
    if (!l.provider) return;
    counts[l.provider] = counts[l.provider] || { total: 0, failures: 0 };
    counts[l.provider].total += 1;
    if (l.type === 'error' || l.success === false) counts[l.provider].failures += 1;
  });
  return counts;
};

export const computeLogCounts = (logs: BrainLogEntry[]) => {
  const errorCount = logs.filter((l) => l.type === 'error' && l.error).length;
  const completionCount = logs.filter((l) => l.type === 'completion').length;
  const cacheHitCount = logs.filter((l) => l.type === 'cache_hit').length;
  return { errorCount, completionCount, cacheHitCount };
};

export const paginateLogs = (
  logs: BrainLogEntry[],
  page: number,
  pageSize: number
): { pagedLogs: BrainLogEntry[]; totalPages: number } => {
  const totalPages = Math.max(1, Math.ceil(logs.length / pageSize));
  const pagedLogs = logs.slice(page * pageSize, (page + 1) * pageSize);
  return { pagedLogs, totalPages };
};
