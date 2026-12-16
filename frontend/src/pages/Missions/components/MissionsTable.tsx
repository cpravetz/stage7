import type { Dispatch, SetStateAction } from 'react';
import type { MissionRow, PendingApproval } from '../../../stores/missionsStore';
import type { MissionAction } from '../hooks/useMissionActions';
import { MissionsBatchBar } from './MissionsBatchBar';
import { MissionsTableBody } from './MissionsTableBody';
import { MissionsTableToolbar } from './MissionsTableToolbar';

interface MissionsTableProps {
  search: string;
  setSearch: Dispatch<SetStateAction<string>>;
  filter: 'all' | MissionRow['status'];
  setFilter: Dispatch<SetStateAction<'all' | MissionRow['status']>>;
  missionsLoading: boolean;
  onRefresh: () => Promise<void>;
  selected: Set<string>;
  onClearSelection: () => void;
  batchDeleting: boolean;
  onDeleteSelected: () => Promise<void>;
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

export function MissionsTable(props: MissionsTableProps) {
  return (
    <div className="card" style={{ marginTop: 0 }}>
      <MissionsTableToolbar {...props} />
      <div className="mission-table-wrapper" style={{ marginTop: 12 }}>
        {props.selected.size > 0 && <MissionsBatchBar {...props} />}
        <MissionsTableBody {...props} />
      </div>
    </div>
  );
}
