import type { WorkflowState } from '../../types';

export const ALLOWED_TRANSITIONS: Record<WorkflowState, WorkflowState[]> = {
  analysis: ['recommendation', 'rejected', 'waiting-on-user'],
  recommendation: ['draft', 'rejected', 'waiting-on-user'],
  draft: ['approved', 'rejected', 'waiting-on-user'],
  approved: ['executed', 'rejected', 'waiting-on-user'],
  executed: [],
  rejected: ['draft'],
  // A run paused on a clarification checkpoint (OD-35 D6) rests here.
  'waiting-on-user': [],
};

export function getAllowedTransitionsFor(state: WorkflowState): WorkflowState[] {
  return ALLOWED_TRANSITIONS[state] || [];
}

export function canTransition(from: WorkflowState, to: WorkflowState): boolean {
  const allowedStates = ALLOWED_TRANSITIONS[from];
  return Boolean(allowedStates && allowedStates.includes(to));
}
