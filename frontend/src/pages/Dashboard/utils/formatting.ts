export const getStatusLabel = (status: string) => {
  switch (status) {
    case 'healthy':
      return 'Online';
    case 'degraded':
      return 'Degraded';
    case 'unhealthy':
      return 'Offline';
    default:
      return 'No Data';
  }
};

export const getMissionStatusLabel = (status: string) => {
  switch (status) {
    case 'running':
      return 'Running';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'canceled':
      return 'Canceled';
    case 'awaiting_review':
      return 'Needs Review';
    case 'incomplete':
      return 'Incomplete';
    default:
      return status.charAt(0).toUpperCase() + status.slice(1);
  }
};

export const formatStarted = (m: { startedAt?: string; timestamp?: number }) => {
  const raw =
    m.startedAt || (m.timestamp ? new Date(m.timestamp).toISOString() : undefined);
  if (!raw) return '—';
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
};

export const formatDuration = (
  m: { startedAt?: string; completedAt?: string; status?: string; timestamp?: number },
  now: number
) => {
  if (!m.startedAt) return '—';
  const started = new Date(m.startedAt).getTime();
  if (Number.isNaN(started)) return '—';
  const end = m.completedAt ? new Date(m.completedAt).getTime() : now;
  const ms = end - started;
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const min = Math.floor(s / 60);
  const rs = s % 60;
  if (min < 60) return rs ? `${min}m ${rs}s` : `${min}m`;
  const h = Math.floor(min / 60);
  const rm = min % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
};
