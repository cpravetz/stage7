import { Link } from 'react-router-dom';
import type { MissionRow as MissionRowType } from '../../../stores/missionsStore';
import { describeMissionSchedule } from '../../../utils/missionSchedule';
import { formatDuration, formatTime, getMissionStatusLabel } from '../utils/missionHelpers';
import type { MissionAction } from '../hooks/useMissionActions';

interface MissionRowProps {
  mission: MissionRowType;
  selected: boolean;
  needsAttention: boolean;
  now: number;
  onToggleSelect: (workflowId: string) => void;
  onAction: (workflowId: string, action: MissionAction) => Promise<void>;
  onRetry: (workflowId: string) => Promise<void>;
  onDelete: (workflowId: string) => Promise<void>;
}

export function MissionRow({
  mission: m,
  selected,
  needsAttention,
  now,
  onToggleSelect,
  onAction,
  onRetry,
  onDelete,
}: MissionRowProps) {
  return (
    <tr style={needsAttention ? { backgroundColor: 'darkslategray', borderLeft: '3px solid #f59e0b' } : undefined}>
      <td>
        <input
          type="checkbox"
          className="mission-select-checkbox"
          checked={selected}
          onChange={() => onToggleSelect(m.workflowId)}
          aria-label={`Select mission ${m.missionId || m.workflowId}`}
        />
      </td>
      <td className="truncate">
        <Link to={`/missions/${encodeURIComponent(m.workflowId)}`}>
          {needsAttention && (
            <span style={{ marginRight: '6px' }} title="Needs attention">🔔</span>
          )}
          {m.missionId}
        </Link>
      </td>
      <td><span className={`badge ${m.status}`}>{getMissionStatusLabel(m.status)}</span></td>
      <td>{m.cronSchedule ? describeMissionSchedule(m.cronSchedule) : '—'}</td>
      <td>{formatTime(m.startedAt || m.timestamp)}</td>
      <td>{formatDuration(m, now)}</td>
      <td>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {['paused', 'pending', 'awaiting_review'].includes(m.status.toLowerCase()) && (
            <button className="small" onClick={() => onAction(m.workflowId, 'start')} title="Start mission">
              Resume
            </button>
          )}
          {m.status.toLowerCase() === 'running' && (
            <button className="small" onClick={() => onAction(m.workflowId, 'pause')} title="Pause mission">
              Pause
            </button>
          )}
          {['running', 'pausing', 'paused'].includes(m.status.toLowerCase()) && (
            <button className="danger small" onClick={() => onAction(m.workflowId, 'stop')} title="Stop mission">
              Stop
            </button>
          )}
          {['failed', 'incomplete', 'canceled'].includes(m.status.toLowerCase()) && (
            <button
              className="secondary small"
              onClick={async () => { await onRetry(m.workflowId); }}
              title="Retry mission"
            >
              Retry
            </button>
          )}
          <button className="danger small" onClick={() => onDelete(m.workflowId)} aria-label={`Delete mission ${m.missionId || m.workflowId}`}>
            Delete
          </button>
        </div>
      </td>
    </tr>
  );
}
