import type { Dispatch, SetStateAction } from 'react';
import type { ArtifactPurposeFilter, ArtifactTypeFilter } from '../utils/artifactHelpers';

export interface MissionArtifactFiltersProps {
  artifactSearch: string;
  onArtifactSearchChange: (value: string) => void;
  missionsLoading: boolean;
  onRefresh: () => void;
  purposeFilter: ArtifactPurposeFilter;
  onPurposeFilterChange: Dispatch<SetStateAction<ArtifactPurposeFilter>>;
  statusFilter: string;
  onStatusFilterChange: Dispatch<SetStateAction<string>>;
  typeFilter: ArtifactTypeFilter;
  onTypeFilterChange: Dispatch<SetStateAction<ArtifactTypeFilter>>;
  showVersionHistory: boolean;
  onShowVersionHistoryChange: Dispatch<SetStateAction<boolean>>;
}

export function MissionArtifactFilters({
  artifactSearch,
  onArtifactSearchChange,
  missionsLoading,
  onRefresh,
  purposeFilter,
  onPurposeFilterChange,
  statusFilter,
  onStatusFilterChange,
  typeFilter,
  onTypeFilterChange,
  showVersionHistory,
  onShowVersionHistoryChange,
}: MissionArtifactFiltersProps) {
  return (
    <>
      <div className="mission-start-collapsed" style={{ marginBottom: 12 }}>
        <input
          type="search"
          placeholder="Search missions, phases, tasks, or artifact names..."
          value={artifactSearch}
          onChange={(e) => onArtifactSearchChange(e.target.value)}
          style={{ flex: 1, minWidth: 280 }}
        />
        <button className="secondary" onClick={onRefresh} disabled={missionsLoading}>
          {missionsLoading ? 'Loading...' : 'Refresh'}
        </button>
      </div>
      <div className="mission-start-collapsed" style={{ marginBottom: 16 }}>
        <label>
          Purpose
          <select value={purposeFilter} onChange={(event) => onPurposeFilterChange(event.target.value as ArtifactPurposeFilter)}>
            <option value="all">All</option>
            <option value="deliverable">Deliverables</option>
            <option value="workproduct">Workproducts</option>
            <option value="execution-outcome">Execution outcomes</option>
          </select>
        </label>
        <label>
          Status
          <select value={statusFilter} onChange={(event) => onStatusFilterChange(event.target.value)}>
            <option value="all">All statuses</option>
            <option value="draft">Draft</option>
            <option value="in_review">Ready for review</option>
            <option value="approved">Approved</option>
            <option value="completed">Completed</option>
            <option value="blocked">Blocked</option>
            <option value="failed">Failed</option>
          </select>
        </label>
        <label>
          File type
          <select value={typeFilter} onChange={(event) => onTypeFilterChange(event.target.value as ArtifactTypeFilter)}>
            <option value="all">All file types</option>
            <option value="document">Documents & structured data</option>
            <option value="pdf">PDF</option>
            <option value="image">Images</option>
            <option value="audio">Audio</option>
            <option value="video">Video</option>
            <option value="other">Other files</option>
          </select>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <input
            type="checkbox"
            checked={showVersionHistory}
            onChange={(event) => onShowVersionHistoryChange(event.target.checked)}
          />
          Include version history
        </label>
      </div>
    </>
  );
}
