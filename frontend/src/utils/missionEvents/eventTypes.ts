import type { FeedEvent } from '../../stores/feedStore';

export interface MissionEventPlanPhase {
  id: string;
  name?: string;
  status?: string;
  tasks?: Array<{ id: string; title?: string; status?: string; output?: string }>;
}

export interface MissionEventPlan {
  summary?: string;
  phases?: MissionEventPlanPhase[];
}

export interface MissionEventPhaseOutput {
  phaseId: string;
  name?: string;
  status?: string;
  tasks?: Array<{ taskId: string; status?: string; output?: string }>;
}

export interface MissionEventDetail {
  status?: string;
  error?: string;
  startedAt?: string | number;
  completedAt?: string | number;
  input?: { prompt?: string };
  output?: { outputs?: {
    status?: string;
    phases?: MissionEventPhaseOutput[];
    gaps?: string[];
    reason?: string;
    pendingInteraction?: { taskTitle?: string; permission?: { toolName?: string } };
  } };
}

export const CONVERSATION_EVENT_TYPES = new Set([
  'user',
  'user_message',
  'tool',
  'assistant',
  'planner_started',
  'planner_progress',
  'plan_generated',
  'clarification_needed',
  'question_asked',
  'permission_required',
  'user_input_resolved',
  'phase_started',
  'phase_completed',
  'phase_approved',
  'phase_rejected',
  'phase_plan_amended',
  'task_started',
  'task_completed',
  'task_incomplete',
  'task_failed',
  'mission_started',
  'mission_completed',
  'mission_failed',
  'mission_canceled',
  'mission_incomplete',
  'mission_needs_review',
  'mission_paused',
  'mission_resumed',
  'approval_requested',
  'approval_approved',
  'approval_rejected',
  'agent_delegation',
  'agent_acknowledgement',
  'agent_response',
  'agent_error',
]);

export const TIMELINE_EVENT_TYPES = new Set([
  'mission_started',
  'mission_completed',
  'mission_failed',
  'mission_canceled',
  'mission_incomplete',
  'mission_needs_review',
  'mission_paused',
  'mission_resumed',
  'planner_started',
  'planner_progress',
  'plan_generated',
  'question_asked',
  'permission_required',
  'user_input_resolved',
  'phase_started',
  'phase_completed',
  'phase_plan_amended',
  'phase_approved',
  'phase_rejected',
  'task_started',
  'task_completed',
  'task_incomplete',
  'task_failed',
  'approval_requested',
  'approval_approved',
  'approval_rejected',
  'agent_delegation',
  'agent_acknowledgement',
  'agent_response',
  'agent_error',
]);

export const FAILURE_LIFECYCLE_TYPES = new Set([
  'mission_failed',
  'mission_canceled',
  'mission_incomplete',
  'mission_needs_review',
  'task_failed',
  'task_incomplete',
]);

/**
 * A mission milestone is announced once. A mission that is restarted after a
 * crash, or retried, announces its start again, and the room must not list
 * the same milestone twice.
 */
export const MILESTONE_EVENT_TYPES = new Set([
  'mission_started',
  'mission_completed',
  'mission_failed',
  'mission_canceled',
  'mission_incomplete',
  'mission_needs_review',
  'mission_resumed',
]);

export const FAILURE_LABELS: Record<string, string> = {
  mission_failed: 'Mission failed',
  mission_canceled: 'Mission canceled',
  mission_incomplete: 'Mission incomplete',
  mission_needs_review: 'Mission needs review',
  task_failed: 'Task failed',
  task_incomplete: 'Task incomplete',
};

export function toTimestamp(value: string | number | undefined): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function eventPhaseId(event: FeedEvent): string | undefined {
  const phaseId = event.metadata?.phaseId;
  return typeof phaseId === 'string' ? phaseId : undefined;
}

export function eventTaskId(event: FeedEvent): string | undefined {
  const taskId = event.metadata?.taskId;
  return typeof taskId === 'string' ? taskId : undefined;
}
