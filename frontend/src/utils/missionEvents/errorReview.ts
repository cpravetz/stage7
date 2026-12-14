import type { FeedEvent } from '../../stores/feedStore';
import { FAILURE_LABELS, FAILURE_LIFECYCLE_TYPES } from './eventTypes';
import {
  isInternalReasoning,
  isJsonPayload,
  sanitizeAgentMessage,
  stripInternalReasoning,
} from './sanitization';
import { userFacingTaskTitle } from './taskTitle';

/**
 * The failure reason is stored on the mission state. Older mission events were
 * persisted without it, so the reason is taken from the mission state whenever
 * the event itself does not carry one.
 */
export function friendlyMissionError(error: string): string {
  const friendly = friendlyMissionErrorText(error);
  const sanitized = sanitizeAgentMessage(friendly, '').text;
  if (sanitized) return sanitized;
  // A structured payload with no readable message is internal data, not an
  // error a person can act on. Never echo the raw object into the feed.
  if (isJsonPayload(friendly.trim())) return 'The Agent returned internal data instead of a readable result.';
  return stripInternalReasoning(friendly);
}

/**
 * Reduces the evidence gaps the evaluator reports to statements that make
 * sense to a person, dropping the internal receipt/step detail that explains
 * how the agents inspected the work.
 */
export function missionGapText(gaps: string[]): string {
  const messages = gaps
    .map((gap) => sanitizeAgentMessage(gap, '').text)
    .filter((gap) => gap.length > 0 && !isInternalReasoning(gap))
    .map((gap) => gap
      .replace(/\bTask\s+"[^"]*"\s*\([^)]*\)\s*/gi, '')
      .replace(/\bPhase\s+"[^"]*"\s*\([^)]*\)\s*/gi, '')
      .replace(/\b(?:Biz[A-Za-z0-9_-]+:)?(?:phase|task)-[A-Za-z0-9:_.-]+\b/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim())
    .map((gap) => /is (?:incomplete|failed), not completed/i.test(gap)
      ? 'One remaining result could not be verified from the saved evidence.'
      : gap)
    .filter(Boolean);
  if (messages.length === 0) return 'Some remaining work could not be verified. Resume from saved progress.';
  return [...new Set(messages)].slice(0, 6).join(' ');
}

export function missionReviewMessage(data: Record<string, unknown>): string {
  const gaps = Array.isArray(data.gaps)
    ? data.gaps.filter((gap): gap is string => typeof gap === 'string' && gap.trim().length > 0)
    : [];
  const task = typeof data.taskTitle === 'string' && data.taskTitle.trim()
    ? ` for "${userFacingTaskTitle(data.taskTitle.trim(), typeof data.taskId === 'string' ? data.taskId : undefined)}"`
    : '';
  if (data.reviewStatus === 'awaiting_user_input') {
    return `Mission needs review: an Agent needs information${task}. Answer the question to continue.`;
  }
  if (data.reviewStatus === 'awaiting_permission') {
    const tool = typeof data.toolName === 'string' && data.toolName.trim() ? ` "${data.toolName.trim()}"` : '';
    return `Mission needs review: an Agent needs permission to use a tool${tool}${task}. Review the request to continue.`;
  }
  if (data.reviewStatus === 'awaiting_clarification') {
    return 'Mission needs review: the planner needs clarification. Answer the questions to continue.';
  }
  const missingArtifacts = [...new Set(gaps.flatMap((gap) => {
    const match = gap.match(/missing expected artifact "([^"\r\n]+)"/i);
    return match ? [match[1]] : [];
  }))];
  if (missingArtifacts.length > 0) {
    const names = missingArtifacts.slice(0, 3).join(', ');
    const extra = gaps.length > missingArtifacts.length || missingArtifacts.length > 3
      ? ' More details are available in the mission timeline.'
      : '';
    const caution = data.outcomeUncertain === true || gaps.some((gap) => /\buncertain\b|outcome.?unknown/i.test(gap))
      ? ' Verify the uncertain outcome before resuming; do not repeat the action.'
      : '';
    return `Mission needs review: the agents could not complete ${names}.${extra}${caution} Select Resume to retry or send guidance.`;
  }
  const friendlyGaps = gaps.map((gap) => {
    const friendly = gap.split(/\s+Reason:\s*/i)[0]
      .replace(/\\r\\n|\\n/g, '\n')
      .replace(/\baction receipt(s?)\b/gi, 'recorded result$1');
    return sanitizeAgentMessage(friendly, '').text
      || sanitizeAgentMessage(friendly.split(/(?<=[.!?])\s+/)[0], '').text;
  }).filter(Boolean);
  const gapText = missionGapText(friendlyGaps.slice(0, 3));
  if (gapText) {
    const reason = typeof data.reason === 'string' ? sanitizeAgentMessage(data.reason, '').text : '';
    const introduction = reason ? `${reason}${/[.!?]$/.test(reason) ? '' : '.'} ` : '';
    const extra = (typeof data.omittedGapCount === 'number' && data.omittedGapCount > 0) || friendlyGaps.length > 3
      ? ` Additional issues are available in the mission details.`
      : '';
    const caution = data.outcomeUncertain === true || /\buncertain\b|outcome.?unknown/i.test(gapText)
      ? ' Verify the uncertain outcome before resuming; do not repeat the action.'
      : '';
    const punctuation = /[.!?]$/.test(gapText) ? '' : '.';
    return `Mission needs review: ${introduction}${gapText}${punctuation}${extra}${caution} Review the issue, then send guidance or select Resume.`;
  }
  const reason = typeof data.reason === 'string' ? sanitizeAgentMessage(data.reason, '').text : '';
  if (reason) {
    const punctuation = /[.!?]$/.test(reason) ? '' : '.';
    return `Mission needs review: ${reason}${punctuation} Review the issue, then send guidance or select Resume.`;
  }
  if (data.outcomeUncertain === true) {
    return 'Mission needs review: an action outcome is uncertain. Verify what happened before resuming; do not repeat the action.';
  }
  return typeof data.omittedGapCount === 'number' && data.omittedGapCount > 0
    ? 'Mission needs review: the issues require further inspection. Check the timeline and mission details before sending guidance or selecting Resume.'
    : 'Mission needs review, but no specific issue was recorded. Check the timeline and plan before sending guidance or selecting Resume.';
}

function friendlyMissionErrorText(error: string): string {
  const trimmed = (error || '').trim();
  if (!trimmed) return 'The mission failed with no error detail recorded. Check the mission activity or retry.';

  // Try to parse structured JSON error payloads for more specific messages
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      // Try to extract a meaningful error message from common shapes
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.error === 'string' && parsed.error.trim()) {
          const inner = parsed.error.trim();
          if (parsed.message && typeof parsed.message === 'string' && parsed.message.trim()) {
            const msg = parsed.message.trim();
            // If error is very generic and message is more specific, use message
            if (/^(error|something went wrong|failed)$/i.test(inner) && msg.length > inner.length) {
              return msg;
            }
          }
          // Check if inner is also JSON
          if (inner.startsWith('{')) {
            try {
              const innerParsed = JSON.parse(inner);
              if (innerParsed && typeof innerParsed === 'object' && typeof innerParsed.message === 'string') {
                return innerParsed.message.trim();
              }
              if (innerParsed && typeof innerParsed === 'object' && typeof innerParsed.error === 'string') {
                return innerParsed.error.trim();
              }
            } catch {}
          }
          return inner;
        }
        if (typeof parsed.message === 'string' && parsed.message.trim()) {
          return parsed.message.trim();
        }
        if (typeof parsed.reason === 'string' && parsed.reason.trim()) {
          return parsed.reason.trim();
        }
      }
    } catch {
      // Fall through to pattern matching
    }
  }

  if (/fetch failed|Agent Runtime API|network error|ECONNREFUSED|ENOTFOUND|timeout|status(?:Code)?:?\s*\d{3}|\{.*"success"\s*:/i.test(trimmed)) {
    const runtimeFailure = trimmed.match(/^Agent Runtime API \S+ failed \((\d{3})\):\s*(.+)$/i);
    if (runtimeFailure) {
      const detail = runtimeFailure[2].trim();
      const timeout = detail.match(/timed out after (\d+)ms/i);
      if (timeout) {
        const milliseconds = Number(timeout[1]);
        const duration = milliseconds >= 60_000
          ? `${Math.round(milliseconds / 60_000)} minute(s)`
          : `${Math.round(milliseconds / 1_000)} second(s)`;
        return `Mission agent request timed out after ${duration}. The planner did not finish generating a plan.`;
      }
      if (/MODEL_SELECTION_EXHAUSTED|No models are eligible|No model available|none completed the request/i.test(detail)) {
        return 'Planning stopped because no eligible LLM provider was available. Restore or configure an eligible provider, then retry.';
      }
      if (/Brain model routing made no progress/i.test(detail)) {
        return 'Planning stopped because the Brain model router repeated a candidate without advancing. Check model-provider availability before retrying.';
      }
      return `Mission agent request failed (HTTP ${runtimeFailure[1]}). Check the mission activity for details.`;
    }
    return `Mission agent request failed. Details: ${trimmed}`;
  }
  return trimmed;
}

export function applyMissionError(events: FeedEvent[], missionError?: string): FeedEvent[] {
  if (!missionError) return events;
  return events.map((event) => {
    const type = String(event.type);
    if (!FAILURE_LIFECYCLE_TYPES.has(type)) return event;
    const existing = event.metadata?.error ?? event.metadata?.reason;
    if (typeof existing === 'string' && existing.trim().length > 0) return event;
    return {
      ...event,
      message: `${FAILURE_LABELS[type] || 'Mission failed'}: ${friendlyMissionError(missionError)}`,
      metadata: { ...(event.metadata || {}), error: missionError },
    };
  });
}
