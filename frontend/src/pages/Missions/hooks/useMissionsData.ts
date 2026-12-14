import { useEffect, useState } from 'react';
import { useMissionsStore } from '../../../stores/missionsStore';

export function useMissionsData() {
  const missions = useMissionsStore((s) => s.missions);
  const missionsLoading = useMissionsStore((s) => s.missionsLoading);
  const missionsError = useMissionsStore((s) => s.missionsError);
  const recurringSchedules = useMissionsStore((s) => s.recurringSchedules);
  const recurringSchedulesError = useMissionsStore((s) => s.recurringSchedulesError);
  const missionsLoaded = useMissionsStore((s) => s.missionsLoaded);
  const pendingApprovals = useMissionsStore((s) => s.pendingApprovals);
  const pendingApprovalsLoading = useMissionsStore((s) => s.pendingApprovalsLoading);
  const fetchMissions = useMissionsStore((s) => s.fetchMissions);
  const fetchRecurringSchedules = useMissionsStore((s) => s.fetchRecurringSchedules);
  const fetchPendingApprovals = useMissionsStore((s) => s.fetchPendingApprovals);

  useEffect(() => {
    fetchMissions();
    void fetchRecurringSchedules();
  }, [fetchMissions, fetchRecurringSchedules]);

  useEffect(() => {
    if (pendingApprovals.length === 0) {
      fetchPendingApprovals();
    }
  }, [pendingApprovals.length, fetchPendingApprovals]);

  const [now, setNow] = useState(Date.now());
  const hasRunning = missions.some((m) => m.status === 'running');
  useEffect(() => {
    if (!hasRunning) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasRunning]);

  const showLoading = !missionsLoaded && missionsLoading;

  return {
    missions,
    missionsLoading,
    missionsError,
    recurringSchedules,
    recurringSchedulesError,
    missionsLoaded,
    pendingApprovals,
    pendingApprovalsLoading,
    fetchMissions,
    fetchRecurringSchedules,
    fetchPendingApprovals,
    now,
    showLoading,
  };
}
