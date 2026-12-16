import type { FeedEvent } from '../../stores/feedStore';
import { eventPhaseId, eventTaskId, MILESTONE_EVENT_TYPES } from './eventTypes';
import { interactionQuestionText } from './interaction';

/**
 * Deduplicate task_completed/task_failed events by phaseId+taskId keeping the latest timestamp.
 */
export function dedupeTaskEvents(events: FeedEvent[]): FeedEvent[] {
  const taskTypes = new Set(['task_completed', 'task_incomplete', 'task_failed']);
  const latest = new Map<string, { event: FeedEvent; index: number }>();
  events.forEach((event, index) => {
    const type = String(event.type);
    if (!taskTypes.has(type)) return;
    const phaseId = eventPhaseId(event) || '';
    const taskId = eventTaskId(event) || '';
    const key = `${type}|${phaseId}|${taskId}`;
    const existing = latest.get(key);
    if (!existing || event.timestamp >= existing.event.timestamp) latest.set(key, { event, index });
  });
  const retainedIndexes = new Set(Array.from(latest.values(), ({ index }) => index));
  return events.filter((event, index) =>
    !taskTypes.has(String(event.type)) || retainedIndexes.has(index),
  );
}

/**
 * Deduplicate planner_progress events, keeping the last announcement of each
 * distinct status|reason key (digits masked) so a stalled planner does not
 * flood the feed while at least one update per state is preserved.
 */
export function dedupePlannerProgress(events: FeedEvent[]): FeedEvent[] {
  const lastByKey = new Map<string, number>();
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (String(event.type) !== 'planner_progress') continue;
    const data = event.metadata || {};
    const key = String(data.status || '') + '|' + String(data.reason || '').replace(/\d+/g, '#');
    lastByKey.set(key, i);
  }
  const keep = new Set(Array.from(lastByKey.values()));
  return events.filter((_, i) => String(events[i].type) !== 'planner_progress' || keep.has(i));
}

/**
 * Collapses duplicate announcements of the same milestone and conflicting
 * terminal lifecycle events so the conversation shows one outcome.
 */
export function dedupeTerminalAndApprovalEvents(events: FeedEvent[], status?: string): FeedEvent[] {
  const terminalTypes = new Set(['mission_completed', 'mission_failed', 'mission_canceled', 'mission_incomplete', 'mission_needs_review']);
  const preferredTerminal = status === 'completed'
    ? 'mission_completed'
    : status === 'failed' || status === 'canceled'
      ? (status === 'canceled' ? 'mission_canceled' : 'mission_failed')
    : status === 'incomplete'
      ? 'mission_incomplete'
    : status === 'awaiting_review'
      ? 'mission_needs_review'
    : null;

  const seenApprovalPhases = new Set<string>();
  const result: FeedEvent[] = [];
  for (const event of events) {
    const type = String(event.type);

    // Dedupe phase_approved / approval_approved for the same phase.
    if (type === 'phase_approved' || type === 'approval_approved') {
      const phaseId = eventPhaseId(event);
      const key = phaseId || `${type}-${event.timestamp}`;
      if (seenApprovalPhases.has(key)) continue;
      seenApprovalPhases.add(key);
    }

    // Drop conflicting terminal events.
    if (terminalTypes.has(type) && type !== 'mission_needs_review') {
      if (preferredTerminal && type !== preferredTerminal) continue;
      // If no preferred, keep only the first terminal encountered.
      if (!preferredTerminal && result.some((e) => terminalTypes.has(String(e.type)) && e.type !== 'mission_needs_review')) continue;
    }

    result.push(event);
  }
  return result;
}

const RESUME_ANNOUNCEMENT_TYPES = ['planner_started', 'plan_generated'];

const BARE_PLANNER_STARTED = /^planning mission\.{0,3}(?: (?:⋯|\.\.\.))?$/i;

const DERIVED_PLANNING_STATUSES = new Set(['running', 'paused', 'awaiting_review']);

function planSourceOf(event: FeedEvent): string {
  const data = event.metadata || {};
  const nested = data.data && typeof data.data === 'object' && !Array.isArray(data.data)
    ? (data.data as Record<string, unknown>)
    : undefined;
  if (typeof data.planSource === 'string') return data.planSource;
  if (typeof data.source === 'string') return data.source;
  return typeof nested?.planSource === 'string' ? nested.planSource : '';
}

/**
 * True for the planner announcements that say nothing new about a mission
 * which already has its plan: the bare "Planning mission" announcement and the
 * "Plan generated" announcement for a plan that was loaded rather than
 * generated.
 */
function isResumeAnnouncement(event: FeedEvent): boolean {
  const type = String(event.type);
  if (!RESUME_ANNOUNCEMENT_TYPES.includes(type)) return false;
  if (type === 'planner_started') {
    return BARE_PLANNER_STARTED.test(String(event.message || '').trim());
  }
  return planSourceOf(event).toLowerCase() === 'loaded';
}

/**
 * After the user answers an interaction the mission resumes with the plan it
 * already has, yet the agents announce "Mission resumed", "Planning mission"
 * and "Plan generated" again, which pushes the user's answer up the thread and
 * out of view. Once a mission has already started, re-planning it is silent:
 * the conversation never gains those announcements, and a turn that only
 * repeats them is tagged so buildTranscript can drop it. A mission that never
 * produced a plan still reports that the planner is working on it.
 *
 * A resumed milestone is kept only until the mission carries on, so an earlier
 * review issue is not resurrected by its removal.
 */
export function mergeResumeMilestones(events: FeedEvent[], status?: string): FeedEvent[] {
  const missionStartedBefore = new Set<string>();
  const resumable = status === undefined || DERIVED_PLANNING_STATUSES.has(status);
  const result: FeedEvent[] = [];
  // A resumed milestone waits for the mission to carry on: keeping it until
  // then stops its removal from resurrecting an earlier review issue. If no
  // further event follows, the bare "Mission resumed" line is kept so the
  // outcome still has its context.
  let heldResume: FeedEvent | null = null;
  const release = (keep: boolean) => {
    if (keep && heldResume) result.push(heldResume);
    heldResume = null;
  };
  for (const event of events) {
    const missionId = event.missionId || '';
    const isOwn = (candidate: FeedEvent | null) => Boolean(candidate && candidate.missionId === missionId);
    if (event.type === 'mission_started') {
      missionStartedBefore.add(missionId);
      release(isOwn(heldResume));
      result.push(event);
      continue;
    }
    if (resumable && missionStartedBefore.has(missionId) && event.type === 'mission_resumed') {
      // Each resume gets a marker so the milestone de-duplication can tell one
      // cycle from the next. It is dropped once real content follows.
      const markedResume: FeedEvent = {
        ...event,
        metadata: { ...(event.metadata || {}), resumeAnnouncement: true },
      };
      release(true);
      heldResume = markedResume;
      continue;
    }
    if (resumable && missionStartedBefore.has(missionId) && isResumeAnnouncement(event)) continue;
    // Any later event of the same mission is the mission carrying on after the
    // reply and replaces the bare "Mission resumed" line.
    release(!isOwn(heldResume));
    result.push(event);
  }
  release(true);
  return result;
}

/**
 * Keeps only the first occurrence of planner_started and plan_generated per
 * mission, and the first occurrence of each distinct monologue message. This
 * prevents a mission that is re-fetched or recovered from flooding the
 * conversation with duplicated planning and reasoning announcements.
 *
 * Dedupe key includes agent identity/role, phase/task context, kind/decision/id
 * from metadata when available, with stable timestamp bucket as fallback.
 */
export function dedupePlannerAndReasoningEvents(events: FeedEvent[]): FeedEvent[] {
  const seen = new Set<string>();
  return events.filter((event) => {
    const type = String(event.type);
    if (type === 'planner_started' || type === 'plan_generated' || type === 'monologue') {
      const data = event.metadata || {};
      const nested = data.data && typeof data.data === 'object' && !Array.isArray(data.data)
        ? (data.data as Record<string, unknown>)
        : undefined;
      const planSource = typeof data.planSource === 'string'
        ? data.planSource
        : (typeof nested?.planSource === 'string' ? String(nested.planSource) : '');
      if (type === 'monologue') {
        const agentId = typeof data.agentId === 'string' ? data.agentId : (typeof event.source === 'string' ? event.source : '');
        const agentRole = typeof data.agentRole === 'string' ? data.agentRole : '';
        const phaseId = typeof data.phaseId === 'string' ? data.phaseId : (typeof nested?.phaseId === 'string' ? String(nested.phaseId) : '');
        const taskId = typeof data.taskId === 'string' ? data.taskId : (typeof nested?.taskId === 'string' ? String(nested.taskId) : '');
        const kind = typeof data.kind === 'string' ? data.kind : (typeof nested?.kind === 'string' ? String(nested.kind) : '');
        const decision = typeof data.decision === 'string' ? data.decision : (typeof nested?.decision === 'string' ? String(nested.decision) : '');
        const stableId = typeof event.id === 'string' && event.id
          ? event.id
          : (typeof data.id === 'string' ? data.id : `${Math.floor((event.timestamp || 0) / 1000)}`);
        const key = `${type}|${agentId}|${agentRole}|${phaseId}|${taskId}|${kind}|${decision}|${stableId}|${event.message}`;
        if (seen.has(key)) return false;
        seen.add(key);
      } else {
        const missionId = event.missionId || '';
        const agentId = typeof data.agentId === 'string' ? data.agentId : '';
        const agentRole = typeof data.agentRole === 'string' ? data.agentRole : '';
        const key = `${type}|${missionId}|${agentId}|${agentRole}|${planSource}`;
        if (seen.has(key)) return false;
        seen.add(key);
      }
    }
    return true;
  });
}

/**
 * Dedupe question_asked events by question text so a repeated ask for the
 * same missing value doesn't flood the conversation.
 */
export function dedupeQuestionAsked(events: FeedEvent[]): FeedEvent[] {
  const seen = new Set<string>();
  return events.filter((event) => {
    if (String(event.type) !== 'question_asked') return true;
    const question = interactionQuestionText(event);
    const key = `question_asked|${event.metadata?.missionId ?? ''}|${question}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * A pending interaction is resolved once: drop repeated user_input_resolved
 * announcements for the same mission, phase, task, and response (e.g. a
 * resume/retry that re-emits the resolution alongside the orchestrator's own).
 */
export function dedupeUserInputResolved(events: FeedEvent[]): FeedEvent[] {
  const seen = new Set<string>();
  return events.filter((event) => {
    if (String(event.type) !== 'user_input_resolved') return true;
    const data = event.metadata || {};
    const response = typeof data.response === 'string' ? data.response : '';
    const key = `user_input_resolved|${event.missionId ?? ''}|${data.phaseId ?? ''}|${data.taskId ?? ''}|${response}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function reviewSignature(event: FeedEvent | undefined): string {
  if (!event) return '';
  const gaps = Array.isArray(event.metadata?.gaps) ? event.metadata.gaps.join('|') : '';
  return `${event.message}|${gaps}`;
}

/**
 * Keeps the first announcement of every mission milestone.
 */
export function listMilestonesOnce(events: FeedEvent[]): FeedEvent[] {
  const listed = new Set<string>();
  const result: FeedEvent[] = [];
  let reviewIndex: number | undefined;
  let reviewSignatures = new Set<string>();
  for (const event of events) {
    const type = String(event.type);
    if (type === 'mission_resumed') {
      reviewIndex = undefined;
      reviewSignatures = new Set<string>();
      if (!MILESTONE_EVENT_TYPES.has(type)) {
        result.push(event);
        continue;
      }
      if (event.metadata?.resumeAnnouncement === true) continue;
      listed.add(type);
      result.push(event);
      continue;
    }
    if (type === 'mission_needs_review') {
      // One review cycle lists one review issue; a repeat of the same issue is
      // not a new outcome.
      const signature = reviewSignature(event);
      if (reviewIndex !== undefined && reviewSignatures.has(signature)) {
        result[reviewIndex] = event;
        continue;
      }
      reviewIndex = result.length;
      reviewSignatures.add(signature);
      result.push(event);
      continue;
    }
    if (!MILESTONE_EVENT_TYPES.has(type)) {
      result.push(event);
      continue;
    }
    if (listed.has(type)) continue;
    listed.add(type);
    result.push(event);
  }
  return result;
}
