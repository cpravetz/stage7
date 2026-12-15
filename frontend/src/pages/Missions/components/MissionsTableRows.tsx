import type { MissionRow, PendingApproval } from '../../../stores/missionsStore';
import { missionNeedsAttention } from '../utils/missionHelpers';
import type { MissionAction } from '../hooks/useMissionActions';
import { MissionRow as MissionRowComponent } from './MissionRow';

interface MissionsTableRowsProps {
  selected: Set<string>;
  filtered: MissionRow[];
  pendingApprovals: PendingApproval[];
  now: number;
  onToggleSelect: (workflowId: string) => void;
  onAction: (workflowId: string, action: MissionAction) => Promise<void>;
  onRetry: (workflowId: string) => Promise<void>;
  onDelete: (workflowId: string) => Promise<void>;
}

export function MissionsTableRows({
  selected,
  filtered,
  pendingApprovals,
  now,
  onToggleSelect,
  onAction,
  onRetry,
  onDelete,
}: MissionsTableRowsProps) {
  return (
    <>
      {filtered.map((m) => (
        <MissionRowComponent
          key={m.workflowId}
          mission={m}
          selected={selected.has(m.workflowId)}
          needsAttention={missionNeedsAttention(m, pendingApprovals)}
          now={now}
          onToggleSelect={onToggleSelect}
          onAction={onAction}
          onRetry={onRetry}
          onDelete={onDelete}
        />
      ))}
    </>
  );
}

interface MissionsTableEmptyRowProps {
  search: string;
  filter: 'all' | MissionRow['status'];
}

export function MissionsTableEmptyRow({ search, filter }: MissionsTableEmptyRowProps) {
  return (
    <tr>
      <td colSpan={7}>
        <div className="empty-state">
          {search.trim() || filter !== 'all'
            ? 'No missions match the current filter.'
            : 'No missions yet. Click "+ Create Mission" to get started.'}
        </div>
      </td>
    </tr>
  );
}

export function MissionsTableLoadingRow() {
  return (
    <tr>
      <td colSpan={7}>
        <div className="loading">Loading missions...</div>
      </td>
    </tr>
  );
}
