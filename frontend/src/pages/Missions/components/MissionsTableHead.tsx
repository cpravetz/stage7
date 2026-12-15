interface MissionsTableHeadProps {
  allVisibleSelected: boolean;
  onToggleSelectAll: () => void;
  visibleIds: string[];
}

export function MissionsTableHead({
  allVisibleSelected,
  onToggleSelectAll,
  visibleIds,
}: MissionsTableHeadProps) {
  return (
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
  );
}
