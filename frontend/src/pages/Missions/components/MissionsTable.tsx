import type { Dispatch, SetStateAction } from 'react';
import type { MissionRow, PendingApproval } from '../../../stores/missionsStore';
import { STATUS_FILTERS, missionNeedsAttention } from '../utils/missionHelpers';
import { MissionRow as MissionRowComponent } from './MissionRow';
import type { MissionAction } from '../hooks/useMissionActions';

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

export function MissionsTable({
  search,
  setSearch,
  filter,
  setFilter,
  missionsLoading,
  onRefresh,
  selected,
  onClearSelection,
  batchDeleting,
  onDeleteSelected,
  allVisibleSelected,
  onToggleSelectAll,
  visibleIds,
  showLoading,
  filtered,
  pendingApprovals,
  now,
  onToggleSelect,
  onAction,
  onRetry,
  onDelete,
}: MissionsTableProps) {
  return (
    <div className="card" style={{ marginTop: 0 }}>
      <div className="mission-start-collapsed">
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            type="search"
            placeholder="Search missions..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ minWidth: 220 }}
          />
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {STATUS_FILTERS.map((sf) => (
              <button
                key={sf.value}
                className={filter === sf.value ? '' : 'secondary'}
                style={{ fontSize: '12px', padding: '4px 8px' }}
                onClick={() => setFilter(sf.value)}
              >
                {sf.label}
              </button>
            ))}
          </div>
          <button className="secondary" onClick={onRefresh} disabled={missionsLoading}>
             {missionsLoading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      <div className="mission-table-wrapper" style={{ marginTop: 12 }}>
        {selected.size > 0 && (
          <div className="mission-batch-bar">
            <span>
              <strong>{selected.size}</strong> mission
              {selected.size === 1 ? '' : 's'} selected
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                className="secondary small"
                onClick={onClearSelection}
                disabled={batchDeleting}
              >
                Clear selection
              </button>
              <button
                className="danger small"
                onClick={onDeleteSelected}
                disabled={batchDeleting}
              >
                {batchDeleting ? 'Deleting…' : 'Delete selected'}
              </button>
            </div>
          </div>
        )}
        <div className="mission-table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th style={{ width: 36 }}>
                  <input
                    type="checkbox"
                    className="mission-select-checkbox"
                    checked={allVisibleSelected}
                    onChange={onToggleSelectAll}
                    disabled={visibleIds.length === 0}
                    aria-label="Select all missions"
                  />
                </th>
                <th>Mission</th>
                <th>Status</th>
                <th>Schedule</th>
                <th>Started</th>
                <th>Duration</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {showLoading ? (
                <tr>
                  <td colSpan={7}>
                    <div className="loading">Loading missions...</div>
                  </td>
                </tr>
              ) : (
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
                  {filtered.length === 0 && (
                    <tr>
                      <td colSpan={7}>
                        <div className="empty-state">
                          {search.trim() || filter !== 'all'
                            ? 'No missions match the current filter.'
                            : 'No missions yet. Click "+ Create Mission" to get started.'}
                        </div>
                      </td>
                    </tr>
                  )}
                </>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
