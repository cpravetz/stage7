import { Link } from 'react-router-dom';
import type { MissionRow as MissionRowType } from '../../../stores/missionsStore';
import { describeMissionSchedule } from '../../../utils/missionSchedule';
import { formatDuration, formatTime, getMissionStatusLabel } from '../utils/missionHelpers';
import type { MissionAction } from '../hooks/useMissionActions';
import { MissionRowActions } from './MissionRowActions';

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
        <MissionRowActions
          status={m.status}
          workflowId={m.workflowId}
          missionLabel={m.missionId || m.workflowId}
          onAction={onAction}
          onRetry={onRetry}
          onDelete={onDelete}
        />
      </td>
    </tr>
  );
}
