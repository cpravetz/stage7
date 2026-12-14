export const STATUS_EVENT_MAP: Record<string, string> = {
  mission_started: 'running',
  mission_paused: 'paused',
  mission_resumed: 'running',
  question_asked: 'awaiting_review',
  permission_required: 'awaiting_review',
  user_input_resolved: 'running',
  mission_completed: 'completed',
  mission_failed: 'failed',
  mission_canceled: 'canceled',
  mission_needs_review: 'awaiting_review',
  mission_incomplete: 'incomplete',
};

export const LIFECYCLE_EVENTS = new Set([
  'mission_paused',
  'mission_resumed',
  'mission_completed',
  'mission_failed',
  'mission_canceled',
  'mission_incomplete',
  'mission_needs_review',
  'phase_completed',
  'phase_approved',
  'phase_rejected',
  'approval_approved',
  'approval_rejected',
  'question_asked',
  'permission_required',
  'user_input_resolved',
  'task_completed',
  'task_incomplete',
  'task_failed',
]);

export const POLL_INTERVAL = 15000;
export const REFRESH_DEBOUNCE = 2000;
