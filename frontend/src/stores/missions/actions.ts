import { fetchJSON, deleteResource } from '../../utils/api';
import { useFeedStore } from '../feedStore';
import type { MissionsState, MissionRow, MissionScheduleRow, PendingApproval } from './types';
import { loadSupplementary } from './supplementary';
import { subscribeToFeed } from './feedProcessor';
import { startPolling } from './selectors';

export const createActions = (set: any, get: () => MissionsState) => ({
  fetchMissions: async () => {
    const hasCached = get().missions.length > 0;
    if (!hasCached) {
      set({ missionsLoading: true });
    }
    try {
      const data = await fetchJSON<{ missions: MissionRow[] }>(
        '/api/temporal/missions'
      );
      const missions = data.missions || [];
      set({
        missions,
        missionsLoaded: true,
        missionsError: null,
        missionsLoading: false,
      });
      useFeedStore.getState().ensureConnected();
      for (const mission of missions) {
        if (mission.status === 'awaiting_review' && !get().details[mission.workflowId]) {
          void get().fetchMissionDetail(mission.workflowId);
        }
      }
    } catch (err) {
      set({
        missionsError:
          err instanceof Error ? err.message : 'Failed to load missions',
        missionsLoading: false,
      });
    }
  },

  fetchRecurringSchedules: async () => {
    try {
      const data = await fetchJSON<{ schedules: MissionScheduleRow[] }>('/api/temporal/missions/recurring');
      set({ recurringSchedules: data.schedules || [], recurringSchedulesError: null });
    } catch (err) {
      set({
        recurringSchedulesError: err instanceof Error ? err.message : 'Failed to load recurring schedules',
      });
    }
  },

  fetchMissionDetail: async (workflowId: string) => {
    set((s: MissionsState) => ({
      detailLoading: { ...s.detailLoading, [workflowId]: true },
      detailError: { ...s.detailError, [workflowId]: null },
    }));
    try {
      const data = await fetchJSON<MissionsState['details'][string]>(
        `/api/temporal/missions/${encodeURIComponent(workflowId)}`
      );
      const enriched = await loadSupplementary(workflowId, data, get().details[workflowId]);
      set((s: MissionsState) => ({
        details: { ...s.details, [workflowId]: enriched },
        detailLoading: { ...s.detailLoading, [workflowId]: false },
        detailError: { ...s.detailError, [workflowId]: null },
      }));
      useFeedStore.getState().ensureConnected();
    } catch (err) {
      set((s: MissionsState) => ({
        detailError: {
          ...s.detailError,
          [workflowId]:
            err instanceof Error ? err.message : 'Failed to load mission',
        },
        detailLoading: { ...s.detailLoading, [workflowId]: false },
      }));
    }
  },

  refreshDetail: async (workflowId: string) => {
    const hasCached = !!get().details[workflowId];
    if (!hasCached) {
      await get().fetchMissionDetail(workflowId);
      return;
    }
    set((s: MissionsState) => ({
      detailLoading: { ...s.detailLoading, [workflowId]: true },
      detailError: { ...s.detailError, [workflowId]: null },
    }));
    try {
      const data = await fetchJSON<MissionsState['details'][string]>(
        `/api/temporal/missions/${encodeURIComponent(workflowId)}`
      );
      const enriched = await loadSupplementary(workflowId, data, get().details[workflowId]);
      set((s: MissionsState) => ({
        details: { ...s.details, [workflowId]: enriched },
        detailLoading: { ...s.detailLoading, [workflowId]: false },
        detailError: { ...s.detailError, [workflowId]: null },
      }));
    } catch (err) {
      set((s: MissionsState) => ({
        detailError: {
          ...s.detailError,
          [workflowId]:
            err instanceof Error
              ? err.message
              : 'Failed to refresh mission',
        },
        detailLoading: { ...s.detailLoading, [workflowId]: false },
      }));
    }
  },

  fetchPendingApprovals: async () => {
    set({ pendingApprovalsLoading: true, pendingApprovalsError: null });
    try {
      const data = await fetchJSON<{ approvals: PendingApproval[] }>(
        '/api/artifacts/missions/approvals'
      );
      set({
        pendingApprovals: data.approvals || [],
        pendingApprovalsLoading: false,
      });
    } catch (err) {
      set({
        pendingApprovalsError:
          err instanceof Error ? err.message : 'Failed to load approvals',
        pendingApprovals: [],
        pendingApprovalsLoading: false,
      });
    }
  },

  deleteMission: async (workflowId: string) => {
    await get().deleteMissions([workflowId]);
  },

  deleteMissions: async (workflowIds: string[]) => {
    if (workflowIds.length === 0) return;

    const targets = workflowIds.map((workflowId) => ({
      workflowId,
      missionId: get().missions.find((m: MissionRow) => m.workflowId === workflowId)?.missionId,
    }));

    const errors: string[] = [];
    const removedMissionIds: string[] = [];
    const deleted = new Set<string>();

    for (const { workflowId, missionId } of targets) {
      try {
        await deleteResource(
          `/api/temporal/missions/${encodeURIComponent(workflowId)}`
        );
      } catch (err) {
        errors.push(
          err instanceof Error
            ? err.message
            : `Failed to delete mission ${workflowId}`
        );
        continue;
      }

      deleted.add(workflowId);
      if (missionId) removedMissionIds.push(missionId);
    }

    set((s: MissionsState) => ({
      missions: s.missions.filter((m: MissionRow) => !deleted.has(m.workflowId)),
      details: Object.fromEntries(
        Object.entries(s.details).filter(([k]) => !deleted.has(k))
      ),
      missionsError: errors.length > 0 ? errors.join('; ') : null,
    }));

    for (const missionId of removedMissionIds) {
      useFeedStore.getState().removeMissionEvents(missionId);
    }
  },

  retryMission: async (workflowId: string, retryPrompt?: string) => {
    try {
      const res = await fetchJSON<{ workflowId: string; status: string; retriedFrom: string; retryCount: number }>(
        `/api/temporal/missions/${encodeURIComponent(workflowId)}/retry`,
        { method: 'POST', body: JSON.stringify({ retryPrompt }) }
      );
      return res;
    } catch (err) {
      throw err instanceof Error ? err : new Error('Failed to retry mission');
    }
  },

  addMission: (mission: MissionRow) => {
    set((s: MissionsState) => {
      const existingIdx = s.missions.findIndex(
        (m: MissionRow) => m.workflowId === mission.workflowId
      );
      if (existingIdx >= 0) {
        const missions = [...s.missions];
        missions[existingIdx] = { ...missions[existingIdx], ...mission };
        return { missions };
      }
      return { missions: [mission, ...s.missions] };
    });
  },

  updateMissionStatus: (identifier: string, status: string, extra?: Partial<MissionRow>) => {
    set((s: MissionsState) => ({
      missions: s.missions.map((m: MissionRow) =>
        m.missionId === identifier || m.workflowId === identifier
          ? { ...m, status, ...extra }
          : m
      ),
    }));
  },

  clearDetail: (workflowId: string) => {
    set((s: MissionsState) => {
      const { [workflowId]: _omit, ...restDetails } = s.details;
      const { [workflowId]: _o2, ...restLoading } = s.detailLoading;
      const { [workflowId]: _o3, ...restError } = s.detailError;
      void _omit; void _o2; void _o3;
      return {
        details: restDetails,
        detailLoading: restLoading,
        detailError: restError,
      };
    });
  },
});

export function initMissionsStore(
  set: any,
  get: () => MissionsState
) {
  subscribeToFeed(get, set);
  startPolling(get);
}
