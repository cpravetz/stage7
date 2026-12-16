import type { MissionRow, PendingApproval } from '../../../stores/missionsStore';

export const STATUS_FILTERS: Array<{ value: 'all' | MissionRow['status']; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'running', label: 'Running' },
  { value: 'paused', label: 'Paused' },
  { value: 'completed', label: 'Completed' },
  { value: 'failed', label: 'Failed' },
  { value: 'canceled', label: 'Canceled' },
  { value: 'awaiting_review', label: 'Needs Review' },
  { value: 'incomplete', label: 'Incomplete' },
];

export function getMissionStatusLabel(status: string) {
  switch (status.toLowerCase()) {
    case 'running': return 'Running';
    case 'pausing': return 'Pausing after current task';
    case 'canceling':
    case 'stopping': return 'Stopping after current task';
    case 'resuming': return 'Resuming';
    case 'paused': return 'Paused';
    case 'completed': return 'Completed';
    case 'failed': return 'Failed';
    case 'canceled': return 'Canceled';
    case 'awaiting_review': return 'Needs Review';
    case 'incomplete': return 'Incomplete';
    default: return status.charAt(0).toUpperCase() + status.slice(1);
  }
}

export function formatTime(ts: number | string | undefined) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString();
}

export function formatDuration(m: MissionRow, now: number) {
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
}

export function computeMissionCounts(missions: MissionRow[]) {
  const c: Record<string, number> = {
    all: missions.length,
    running: 0,
    completed: 0,
    failed: 0,
    canceled: 0,
    awaiting_review: 0,
    incomplete: 0,
  };
  for (const m of missions) {
    const status = m.status.toLowerCase();
    c[status] = (c[status] || 0) + 1;
  }
  return c;
}

export function filterMissions(
  missions: MissionRow[],
  filter: 'all' | MissionRow['status'],
  search: string,
) {
  const q = search.trim().toLowerCase();
  return missions.filter((m) => {
    const isActiveTransition = filter === 'running'
      && ['pausing', 'canceling', 'stopping', 'resuming'].includes(m.status.toLowerCase());
    if (filter !== 'all' && m.status.toLowerCase() !== filter && !isActiveTransition) return false;
    if (!q) return true;
    return (
      m.missionId.toLowerCase().includes(q) ||
      m.workflowId.toLowerCase().includes(q) ||
      (m.prompt || '').toLowerCase().includes(q)
    );
  });
}

export function missionNeedsAttention(m: MissionRow, pendingApprovals: PendingApproval[]) {
  return m.status === 'awaiting_review'
    || pendingApprovals.some((p) => p.missionId === m.missionId);
}

export function getPendingApprovalMissionCount(
  pendingApprovals: PendingApproval[],
  missions: MissionRow[],
) {
  const missionIds = new Set(
    pendingApprovals
      .filter((p) => missions.some((m) => m.missionId === p.missionId))
      .map((p) => p.missionId)
  );
  return missionIds.size;
}
