import { sanitizeAgentMessage } from './sanitization';
import { missionGapText } from './gapText';
import { userFacingTaskTitle } from './taskTitle';

/** " for \"<task title>\"" suffix when the review event names a task. */
function taskSuffix(data: Record<string, unknown>): string {
  return typeof data.taskTitle === 'string' && data.taskTitle.trim()
    ? ` for "${userFacingTaskTitle(data.taskTitle.trim(), typeof data.taskId === 'string' ? data.taskId : undefined)}"`
    : '';
}

/** Builds the review message for the named-artifacts case. */
function missingArtifactMessage(
  gaps: string[],
  data: Record<string, unknown>,
): string | null {
  const missingArtifacts = [...new Set(gaps.flatMap((gap) => {
    const match = gap.match(/missing expected artifact "([^"\r\n]+)"/i);
    return match ? [match[1]] : [];
  }))];
  if (missingArtifacts.length === 0) return null;
  const names = missingArtifacts.slice(0, 3).join(', ');
  const extra = gaps.length > missingArtifacts.length || missingArtifacts.length > 3
    ? ' More details are available in the mission timeline.'
    : '';
  const caution = data.outcomeUncertain === true || gaps.some((gap) => /\buncertain\b|outcome.?unknown/i.test(gap))
    ? ' Verify the uncertain outcome before resuming; do not repeat the action.'
    : '';
  return `Mission needs review: the agents could not complete ${names}.${extra}${caution} Select Resume to retry or send guidance.`;
}

/** Builds the review message from sanitized evidence-gap text, if any remains. */
function gapReviewMessage(
  gaps: string[],
  data: Record<string, unknown>,
): string | null {
  const friendlyGaps = gaps.map((gap) => {
    const friendly = gap.split(/\s+Reason:\s*/i)[0]
      .replace(/\\r\\n|\\n/g, '\n')
      .replace(/\baction receipt(s?)\b/gi, 'recorded result$1');
    return sanitizeAgentMessage(friendly, '').text
      || sanitizeAgentMessage(friendly.split(/(?<=[.!?])\s+/)[0], '').text;
  }).filter(Boolean);
  if (friendlyGaps.length === 0) return null;
  const gapText = missionGapText(friendlyGaps.slice(0, 3));
  if (!gapText) return null;
  const reason = typeof data.reason === 'string' ? sanitizeAgentMessage(data.reason, '').text : '';
  const introduction = reason ? `${reason}${/[.!?]$/.test(reason) ? '' : '.'} ` : '';
  const extra = (typeof data.omittedGapCount === 'number' && data.omittedGapCount > 0) || friendlyGaps.length > 3
    ? ' Additional issues are available in the mission details.'
    : '';
  const caution = data.outcomeUncertain === true || /\buncertain\b|outcome.?unknown/i.test(gapText)
    ? ' Verify the uncertain outcome before resuming; do not repeat the action.'
    : '';
  const punctuation = /[.!?]$/.test(gapText) ? '' : '.';
  return `Mission needs review: ${introduction}${gapText}${punctuation}${extra}${caution} Review the issue, then send guidance or select Resume.`;
}

/**
 * Reduces the evidence gaps the evaluator reports to statements that make
 * sense to a person, dropping the internal receipt/step detail.
 */
export function missionReviewMessage(data: Record<string, unknown>): string {
  const gaps = Array.isArray(data.gaps)
    ? data.gaps.filter((gap): gap is string => typeof gap === 'string' && gap.trim().length > 0)
    : [];
  const task = taskSuffix(data);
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
  const artifactMessage = missingArtifactMessage(gaps, data);
  if (artifactMessage) return artifactMessage;

  const gapMessage = gapReviewMessage(gaps, data);
  if (gapMessage) return gapMessage;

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
