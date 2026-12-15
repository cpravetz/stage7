import { useEffect, useState, useCallback } from 'react';
import { useFeedStore } from '../../../stores/feedStore';
import { useMissionsStore } from '../../../stores/missionsStore';
import { fetchJSON, withAuthHeaders } from '../../../utils/api';

export interface ServiceInfo {
  id: string;
  name: string;
  baseUrl: string;
  status: 'healthy' | 'degraded' | 'unhealthy' | 'unknown';
  lastChecked: number;
}

const REFRESH_INTERVAL = 20000;

async function fetchServiceHealth(svc: ServiceInfo): Promise<ServiceInfo> {
  try {
    const res = await fetch(`/api/gateway/services/${svc.id}/health`, withAuthHeaders({
      method: 'GET',
    }));
    if (res.ok) {
      const health = await res.json();
      return {
        ...svc,
        status: health.status || 'unknown',
        lastChecked: health.lastChecked || Date.now(),
      };
    }
  } catch {
    // ignore
  }
  return {
    ...svc,
    status: 'unknown' as const,
    lastChecked: Date.now(),
  };
}

function useRunningInterval(hasRunning: boolean, setNow: (now: number) => void) {
  useEffect(() => {
    if (!hasRunning) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasRunning, setNow]);
}

function useAutoRefresh(loadServices: () => Promise<void>, fetchMissions: () => void, ensureConnected: () => void) {
  useEffect(() => {
    ensureConnected();
    loadServices();
    fetchMissions();
    const interval = setInterval(() => {
      loadServices();
      fetchMissions();
    }, REFRESH_INTERVAL);
    return () => clearInterval(interval);
  }, [loadServices, fetchMissions, ensureConnected]);
}

export function useDashboardData() {
  const [services, setServices] = useState<ServiceInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const feedEvents = useFeedStore((state) => state.events);
  const feedConnected = useFeedStore((state) => state.connected);
  const ensureConnected = useFeedStore((state) => state.ensureConnected);

  const missions = useMissionsStore((s) => s.missions);
  const missionsLoading = useMissionsStore((s) => s.missionsLoading);
  const missionsLoaded = useMissionsStore((s) => s.missionsLoaded);
  const deleteMission = useMissionsStore((s) => s.deleteMission);
  const fetchMissions = useMissionsStore((s) => s.fetchMissions);
  const pendingApprovals = useMissionsStore((s) => s.pendingApprovals);

  const [now, setNow] = useState(Date.now());
  const hasRunning = missions.some((m) => m.status === 'running');
  useRunningInterval(hasRunning, setNow);

  const loadServices = useCallback(async () => {
    try {
      const data = await fetchJSON<{ services?: ServiceInfo[] }>(`/api/gateway/services`);
      const list = (data.services || []) as ServiceInfo[];
      const withHealth = await Promise.all(list.map(fetchServiceHealth));
      setServices(withHealth);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load services');
    } finally {
      setLoading(false);
    }
  }, []);

  useAutoRefresh(loadServices, fetchMissions, ensureConnected);

  return {
    services,
    loading,
    error,
    feedEvents,
    feedConnected,
    missions,
    missionsLoading,
    missionsLoaded,
    deleteMission,
    fetchMissions,
    pendingApprovals,
    now,
  };
}