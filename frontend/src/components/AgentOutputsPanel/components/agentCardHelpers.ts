import {
  getCompletedTaskTitle,
  getThought,
  isReasoningEvent,
  getReasoningDedupeKey,
  LIFECYCLE_EVENT_TYPES,
} from '../utils';

export type AgentCardEvent = {
  type: string;
  source?: string;
  message: string;
  timestamp?: number;
  metadata?: Record<string, unknown>;
  id?: string;
};

const COMPLETED_TYPES = new Set(['task_completed', 'task_incomplete', 'task_failed']);

const DECISION_TYPES = new Set([
  'monologue', 'plan_generated', 'planner_started', 'planner_progress',
  'phase_plan_amended', 'phase_completed', 'phase_approved', 'phase_rejected',
  'approval_requested', 'approval_approved', 'approval_rejected',
  'task_started', 'clarification_needed', 'question_asked',
  'agent_delegation', 'agent_acknowledgement', 'agent_response', 'agent_error',
]);

export function getCompletedTasks(events: AgentCardEvent[]) {
  return events
    .filter((event) => COMPLETED_TYPES.has(event.type))
    .map((event) => ({ event, title: getCompletedTaskTitle(event) }))
    .filter((item): item is { event: AgentCardEvent; title: string } => !!item.title)
    .slice(-4);
}

export function getDecisionEvents(events: AgentCardEvent[]) {
  return events.filter((event) => DECISION_TYPES.has(event.type)).slice(-6);
}

export function getRecentOutputs(events: AgentCardEvent[]) {
  return events
    .filter((ev) => (
      (!isReasoningEvent(ev) && !LIFECYCLE_EVENT_TYPES.has(ev.type))
      || ((ev.type === 'task_completed' || ev.type === 'task_incomplete') && typeof ev.metadata?.output === 'string')
    ))
    .slice(-4);
}

export function dedupeDecisions(decisionEvents: AgentCardEvent[]) {
  const seen = new Set<string>();
  return decisionEvents.filter((event) => {
    const key = getReasoningDedupeKey(event);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function getDecisionThought(event: AgentCardEvent) {
  return event.type === 'question_asked'
    ? (event.metadata?.question as string) || event.message
    : getThought(event) || event.message;
}

export function getCompletedLabel(type: string) {
  return type === 'task_failed' ? 'Failed' : type === 'task_incomplete' ? 'Incomplete' : 'Completed';
}
