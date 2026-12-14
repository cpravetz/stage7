import type { MissionsState } from './types';
import { STATUS_EVENT_MAP, POLL_INTERVAL } from './constants';

let pollTimer: ReturnType<typeof setInterval> | null = null;
let feedUnsub: (() => void) | null = null;
const lastRefreshByMission = new Map<string, number>();

export function startPolling(getState: () => MissionsState) {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    const state = getState();
    if (!state.missionsLoaded) return;
    state.fetchMissions();
    state.fetchPendingApprovals();
    state.fetchRecurringSchedules();
  }, POLL_INTERVAL);
}

export function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

export function findDetailKey(getState: () => MissionsState, missionId: string): string | undefined {
  return Object.keys(getState().details).find(
    (k) => getState().details[k]?.missionId === missionId
  );
}

export function getMissionStatusFromEvent(type: string): string | null {
  return STATUS_EVENT_MAP[type] || null;
}

export function getLastRefreshByMission(): Map<string, number> {
  return lastRefreshByMission;
}

export function getFeedUnsub(): (() => void) | null {
  return feedUnsub;
}

export function setFeedUnsub(unsub: (() => void) | null) {
  feedUnsub = unsub;
}

export { POLL_INTERVAL, REFRESH_DEBOUNCE } from './constants';
