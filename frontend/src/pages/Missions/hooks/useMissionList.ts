import { useEffect, useMemo, useState } from 'react';
import { useMissionsStore, type MissionRow } from '../../../stores/missionsStore';
import { computeMissionCounts, filterMissions } from '../utils/missionHelpers';

export function useMissionList(missions: MissionRow[]) {
  const deleteMissions = useMissionsStore((s) => s.deleteMissions);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchDeleting, setBatchDeleting] = useState(false);

  const [filter, setFilter] = useState<'all' | MissionRow['status']>('all');
  const [search, setSearch] = useState('');

  // Drop selections for missions that no longer exist after a refresh or delete.
  useEffect(() => {
    setSelected((prev) => {
      const known = new Set(missions.map((m) => m.workflowId));
      const next = new Set(Array.from(prev).filter((id) => known.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [missions]);

  const filtered = useMemo(
    () => filterMissions(missions, filter, search),
    [missions, filter, search],
  );

  const visibleIds = useMemo(
    () => filtered.map((m) => m.workflowId),
    [filtered]
  );
  const allVisibleSelected =
    visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));

  const toggleSelect = (workflowId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(workflowId)) next.delete(workflowId);
      else next.add(workflowId);
      return next;
    });
  };

  const toggleSelectAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) visibleIds.forEach((id) => next.delete(id));
      else visibleIds.forEach((id) => next.add(id));
      return next;
    });
  };

  const handleDeleteSelected = async () => {
    const ids = Array.from(selected);
    if (ids.length === 0) return;
    const label = ids.length === 1 ? 'mission' : 'missions';
    if (
      !window.confirm(
        `Delete ${ids.length} ${label}? Their live feed events and artifacts are removed as well.`
      )
    ) {
      return;
    }
    setBatchDeleting(true);
    try {
      await deleteMissions(ids);
      setSelected(new Set());
    } finally {
      setBatchDeleting(false);
    }
  };

  const counts = useMemo(() => computeMissionCounts(missions), [missions]);

  return {
    selected,
    setSelected,
    batchDeleting,
    filter,
    setFilter,
    search,
    setSearch,
    filtered,
    visibleIds,
    allVisibleSelected,
    toggleSelect,
    toggleSelectAll,
    handleDeleteSelected,
    counts,
  };
}
