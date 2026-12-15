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
  useEffect(() => {
    if (!hasRunning) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasRunning]);

  const loadServices = useCallback(async () => {
    try {
      const data = await fetchJSON<{ services?: ServiceInfo[] }>(`/api/gateway/services`);
      const list = (data.services || []) as ServiceInfo[];
      const withHealth = await Promise.all(
        list.map(async (svc) => {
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
        })
      );
      setServices(withHealth);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load services');
    } finally {
      setLoading(false);
    }
  }, []);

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
