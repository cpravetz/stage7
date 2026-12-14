import type { FeedEvent } from '../feedStore';
import type { MissionsState, MissionRow } from './types';
import { useFeedStore } from '../feedStore';
import { STATUS_EVENT_MAP, LIFECYCLE_EVENTS } from './constants';
import { findDetailKey, getLastRefreshByMission, getFeedUnsub, setFeedUnsub, REFRESH_DEBOUNCE } from './selectors';

export function processFeedEvents(
  getState: () => MissionsState,
  setState: (partial: Partial<MissionsState> | ((state: MissionsState) => Partial<MissionsState>)) => void,
  newEvents: FeedEvent[]
) {
  const store = getState();
  const updates: Array<{
    identifier: string;
    status: string;
    extra?: Partial<MissionRow>;
  }> = [];
  const updatedMissions = new Set<string>();

  for (const evt of [...newEvents].sort((a, b) => b.timestamp - a.timestamp)) {
    const newStatus = STATUS_EVENT_MAP[evt.type as string];
    if (!newStatus) continue;

    const eventMissionId = evt.missionId;
    if (!eventMissionId) continue;

    const existing = store.missions.find(
      (m) => m.missionId === eventMissionId || m.workflowId === eventMissionId
    );

    if (existing && !updatedMissions.has(existing.workflowId)) {
      updatedMissions.add(existing.workflowId);
      if (existing.status === newStatus) continue;
      const extra: Partial<MissionRow> = {};
      if (
        newStatus === 'completed' ||
        newStatus === 'failed' ||
        newStatus === 'canceled' ||
        newStatus === 'incomplete'
      ) {
        extra.completedAt = new Date(evt.timestamp).toISOString();
      } else if (newStatus === 'running') {
        extra.startedAt =
          existing.startedAt || new Date(evt.timestamp).toISOString();
      }
      updates.push({ identifier: existing.workflowId, status: newStatus, extra });
    }
  }

  if (updates.length > 0) {
    setState((s) => ({
      missions: s.missions.map((m) => {
        const upd = updates.find(
          (u) => m.workflowId === u.identifier || m.missionId === u.identifier
        );
        return upd ? { ...m, status: upd.status, ...upd.extra } : m;
      }),
    }));
  }

  const now = Date.now();

  for (const evt of newEvents) {
    if (!LIFECYCLE_EVENTS.has(evt.type as string) && evt.type !== 'approval_requested') continue;
    const eventMissionId = evt.missionId;
    if (!eventMissionId) continue;

    const detailKey = findDetailKey(getState, eventMissionId);
    if (!detailKey) {
      if (evt.type === 'question_asked' || evt.type === 'permission_required') {
        const workflowId = eventMissionId.startsWith('mission-')
          ? eventMissionId
          : `mission-${eventMissionId}`;
        void getState().fetchMissionDetail(workflowId);
      }
      continue;
    }

    const lastRefresh = getLastRefreshByMission().get(detailKey) || 0;
    const isInteractionEvent = evt.type === 'question_asked'
      || evt.type === 'permission_required'
      || evt.type === 'user_input_resolved';
    if (
      evt.type !== 'approval_requested'
      && !isInteractionEvent
      && now - lastRefresh < REFRESH_DEBOUNCE
    ) continue;
    getLastRefreshByMission().set(detailKey, now);

    const loading = store.detailLoading[detailKey];
    if (loading && !isInteractionEvent) continue;

    void getState().refreshDetail(detailKey);
  }
}

export function subscribeToFeed(
  getState: () => MissionsState,
  setState: (partial: Partial<MissionsState> | ((state: MissionsState) => Partial<MissionsState>)) => void
) {
  if (getFeedUnsub()) getFeedUnsub()!();
  setFeedUnsub(
    useFeedStore.subscribe((state, previous) => {
      if (state.events === previous.events) return;
      const previousIds = new Set(previous.events.map((event) => event.id));
      const latestStatusByMission = new Map<string, number>();
      for (const event of previous.events) {
        if (!event.missionId || !STATUS_EVENT_MAP[event.type]) continue;
        const missionId = event.missionId.replace(/^mission-/, '');
        latestStatusByMission.set(missionId, Math.max(latestStatusByMission.get(missionId) ?? 0, event.timestamp));
      }
      const newEvents = state.events.filter((event) => {
        if (previousIds.has(event.id)) return false;
        if (!event.missionId || !STATUS_EVENT_MAP[event.type]) return true;
        return event.timestamp >= (latestStatusByMission.get(event.missionId.replace(/^mission-/, '')) ?? 0);
      });
      if (newEvents.length > 0) processFeedEvents(getState, setState, newEvents);
    })
  );
}
