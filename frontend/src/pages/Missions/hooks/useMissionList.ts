import { useEffect, useMemo, useState } from 'react';
import { useMissionsStore, type MissionRow } from '../../../stores/missionsStore';
import { computeMissionCounts, filterMissions } from '../utils/missionHelpers';
import {
  deleteSelectedMissions,
  isAllVisibleSelected,
  pruneSelected,
  toggleAllSelected,
  toggleSelected,
} from './missionSelection';

export function useMissionList(missions: MissionRow[]) {
  const deleteMissions = useMissionsStore((s) => s.deleteMissions);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [filter, setFilter] = useState<'all' | MissionRow['status']>('all');
  const [search, setSearch] = useState('');

  useEffect(() => {
    setSelected((prev) => pruneSelected(prev, missions));
  }, [missions]);

  const filtered = useMemo(
    () => filterMissions(missions, filter, search),
    [missions, filter, search],
  );
  const visibleIds = useMemo(
    () => filtered.map((m) => m.workflowId),
    [filtered],
  );
  const allVisibleSelected = isAllVisibleSelected(selected, visibleIds);

  const toggleSelect = (workflowId: string) => {
    setSelected((prev) => toggleSelected(prev, workflowId));
  };

  const toggleSelectAll = () => {
    setSelected((prev) => toggleAllSelected(prev, visibleIds, allVisibleSelected));
  };

  const handleDeleteSelected = async () => {
    await deleteSelectedMissions({
      selected, deleteMissions, setBatchDeleting, setSelected,
    });
  };

  const counts = useMemo(() => computeMissionCounts(missions), [missions]);

  return {
    selected, setSelected, batchDeleting, filter, setFilter, search, setSearch,
    filtered, visibleIds, allVisibleSelected, toggleSelect, toggleSelectAll,
    handleDeleteSelected, counts,
  };
}
