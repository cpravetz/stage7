import type { Dispatch, SetStateAction } from 'react';
import type { MissionRow } from '../../../stores/missionsStore';
import { STATUS_FILTERS } from '../utils/missionHelpers';

interface MissionsTableToolbarProps {
  search: string;
  setSearch: Dispatch<SetStateAction<string>>;
  filter: 'all' | MissionRow['status'];
  setFilter: Dispatch<SetStateAction<'all' | MissionRow['status']>>;
  missionsLoading: boolean;
  onRefresh: () => Promise<void>;
}

export function MissionsTableToolbar({
  search,
  setSearch,
  filter,
  setFilter,
  missionsLoading,
  onRefresh,
}: MissionsTableToolbarProps) {
  return (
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
  );
}
