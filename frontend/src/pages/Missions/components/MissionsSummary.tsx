import type { MissionRow, PendingApproval } from '../../../stores/missionsStore';
import { getPendingApprovalMissionCount } from '../utils/missionHelpers';

interface MissionsSummaryProps {
  counts: Record<string, number>;
  pendingApprovals: PendingApproval[];
  pendingApprovalsLoading: boolean;
  missions: MissionRow[];
  onCreate: () => void;
}

export function MissionsSummary({
  counts,
  pendingApprovals,
  pendingApprovalsLoading,
  missions,
  onCreate,
}: MissionsSummaryProps) {
  const pendingApprovalMissionCount = getPendingApprovalMissionCount(pendingApprovals, missions);

  return (
    <div className="mission-start-collapsed">
      <div className="mission-summary">
        <span><strong>{counts.all}</strong> total</span>
        <span style={{ color: '#22c55e' }}><strong>{counts.running}</strong> running</span>
        <span style={{ color: '#38bdf8' }}><strong>{counts.completed}</strong> completed</span>
        <span style={{ color: '#ef4444' }}><strong>{counts.failed}</strong> failed</span>
        <span style={{ color: '#f59e0b' }}><strong>{counts.canceled}</strong> canceled</span>
        <span style={{ color: '#eab308' }}><strong>{counts.awaiting_review || 0}</strong> needs review</span>
        <span style={{ color: '#a78bfa' }}><strong>{counts.incomplete || 0}</strong> incomplete</span>
        {!pendingApprovalsLoading && pendingApprovals.length > 0 && pendingApprovalMissionCount > 0 && (
          <span style={{ color: '#ef4444' }}><strong>{pendingApprovalMissionCount}</strong> missions with ⏳ pending approval</span>
        )}
      </div>
      <button onClick={onCreate}>+ Create Mission</button>
    </div>
  );
}
