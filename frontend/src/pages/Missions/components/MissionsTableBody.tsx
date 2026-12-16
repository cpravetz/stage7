import type { MissionRow, PendingApproval } from '../../../stores/missionsStore';
import type { MissionAction } from '../hooks/useMissionActions';
import { MissionsTableHead } from './MissionsTableHead';
import {
  MissionsTableEmptyRow,
  MissionsTableLoadingRow,
  MissionsTableRows,
} from './MissionsTableRows';

interface MissionsTableBodyProps {
  search: string;
  filter: 'all' | MissionRow['status'];
  selected: Set<string>;
  allVisibleSelected: boolean;
  onToggleSelectAll: () => void;
  visibleIds: string[];
  showLoading: boolean;
  filtered: MissionRow[];
  pendingApprovals: PendingApproval[];
  now: number;
  onToggleSelect: (workflowId: string) => void;
  onAction: (workflowId: string, action: MissionAction) => Promise<void>;
  onRetry: (workflowId: string) => Promise<void>;
  onDelete: (workflowId: string) => Promise<void>;
}

export function MissionsTableBody(props: MissionsTableBodyProps) {
  return (
    <div className="mission-table-scroll">
      <table className="data-table">
        <MissionsTableHead {...props} />
        <tbody>
          {props.showLoading ? (
            <MissionsTableLoadingRow />
          ) : (
            <>
              <MissionsTableRows {...props} />
              {props.filtered.length === 0 && <MissionsTableEmptyRow {...props} />}
            </>
          )}
        </tbody>
      </table>
    </div>
  );
}
