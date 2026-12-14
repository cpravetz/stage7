import { create } from 'zustand';
import type { MissionsState } from './types';
import { createActions, initMissionsStore as initActions } from './actions';

const initialState: Omit<MissionsState, keyof ReturnType<typeof createActions>> = {
  missions: [],
  missionsLoaded: false,
  missionsLoading: false,
  missionsError: null,
  recurringSchedules: [],
  recurringSchedulesError: null,
  details: {},
  detailLoading: {},
  detailError: {},
  pendingApprovals: [],
  pendingApprovalsLoading: false,
  pendingApprovalsError: null,
};

export const useMissionsStore = create<MissionsState>((set, get) => ({
  ...initialState,
  ...createActions(set, get),
}));

export function initMissionsStore() {
  const { getState, setState } = useMissionsStore;
  initActions(setState, getState);
}
