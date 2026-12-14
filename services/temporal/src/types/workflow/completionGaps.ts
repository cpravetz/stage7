import { sanitizeAgentMessage } from '@stage7/shared';

export function isConfigurationBlocker(evidence: string[]): boolean {
  const text = evidence.join('\n');
  // Only a missing secret or an authorization decision is a user blocker. A
  // missing tool/capability is self-service: the system must discover, compose,
  // or create and verify it, so tool/catalog/provider/configuration subjects are
  // deliberately excluded here.
  const missingSignal = /\b(?:missing|required|needed|not provided|not supplied|denied|forbidden|not authorized)\b/i;
  const secretSignal = /\b(?:api ?key|access ?key|secret|token|password|credential|authentication|authorization|permission)\b/i;
  return missingSignal.test(text) && secretSignal.test(text);
}

export function missionConfigurationQuestion(missionGoal: string): string {
  return `I could not complete "${missionGoal}" because a required secret or authorization is missing. I have already tried to discover, resolve, or create the needed capability automatically. Provide the specific requested value (for example an API key or token) or grant the required permission, then reply here so I can resume.`;
}

function gapRequiresUserInput(gap: string): boolean {
  return /\b(?:ask(?:ing)? (?:you|the user)|user (?:must|needs to|should)|provide (?:your|a) (?:value|answer|decision|approval)|approval required|requires? (?:your|user) (?:approval|decision|input|response)|question requiring|waiting for (?:your|user))\b/i.test(gap);
}

/**
 * Gaps that describe lost, unrecorded, or malformed data/state rather than a
 * genuine unmet mission requirement. Data and state errors must never abort a
 * mission: the mission is resumable and the affected task can be retried.
 */
export function gapIsDataOrStateIssue(gap: string): boolean {
  return /\bhas no execution result\b/i.test(gap)
    || /\bno non-empty deliverable content or file reference was recorded\b/i.test(gap)
    || /\bunreadable action-receipt record\b/i.test(gap)
    || /\bexecution result is missing its (?:phase|task) ID\b/i.test(gap)
    || /\breturned internal data instead of\b/i.test(gap)
    || /\breturned an internal structured payload\b/i.test(gap)
    || /\bcontains no usable result\b/i.test(gap)
    || /\bstate (?:is )?(?:missing|inconsistent|lost)\b/i.test(gap);
}

export function missionGapTextForUser(gap: string): string {
  let text = sanitizeAgentMessage(gap, '').text.trim();
  if (!text) return '';
  text = text
    .replace(/\bTask\s+"[^"]*"\s*\([^)]*\)\s*/gi, '')
    .replace(/\bPhase\s+"[^"]*"\s*\([^)]*\)\s*/gi, '')
    .replace(/\b(?:Biz[A-Za-z0-9_-]+:)?(?:phase|task)-[A-Za-z0-9:_.-]+\b/gi, '')
    .replace(/\s*\([^)]*\b(?:attempt|review)\s+\d+\b[^)]*\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^\s*(?:is|are)\s+/i, '')
    .trim();
  if (/unreadable|no usable result|no execution result|missing expected artifact|is incomplete, not completed|could not resolve|no non-empty deliverable/i.test(text)) {
    return 'One remaining result could not be verified from the saved evidence. It can be resumed without repeating completed work.';
  }
  return text.replace(/[.;]\s*$/, '');
}

export function classifyMissionCompletionGaps(
  missionGoal: string,
  gaps: string[],
  options?: { pendingUserInteraction?: boolean; failureCode?: string },
): { status: 'awaiting_review' | 'incomplete'; reason: string; question?: string } {
  const evidence = gaps.filter(Boolean);
  if (options?.pendingUserInteraction || evidence.some(gapRequiresUserInput)) {
    return {
      status: 'awaiting_review',
      reason: evidence[0] || 'User input is required before the mission can continue.',
      question: evidence.find(gapRequiresUserInput) || evidence[0],
    };
  }

  const configFailure = options?.failureCode === 'CREDENTIAL_REQUIRED'
    || options?.failureCode === 'CONFIGURATION_REQUIRED'
    || isConfigurationBlocker(evidence);
  if (configFailure) {
    return {
      status: 'awaiting_review',
      reason: evidence[0] || 'Required configuration is missing.',
      question: missionConfigurationQuestion(missionGoal),
    };
  }

  // A data/state problem means recorded evidence was lost or unreadable, not
  // that the mission outcome is unachievable. Route it to a resumable review
  // state so the affected task is retried instead of aborting the mission.
  const stateGaps = evidence.filter(gapIsDataOrStateIssue);
  const taskStateGaps = evidence.filter((gap) =>
    /\b(?:is incomplete, not completed|is failed, not completed|has no execution result|could not produce|made no observable progress)\b/i.test(gap),
  );
  if (stateGaps.length > 0 || taskStateGaps.length > 0) {
    const first = missionGapTextForUser(taskStateGaps[0] || stateGaps[0] || evidence[0]);
    return {
      status: 'awaiting_review',
      reason: `The mission reached a safe pause before completion could be verified. ${first} Resume to retry only the affected work without repeating completed work.`,
      question: 'Resume the mission to retry the remaining work from saved progress?',
    };
  }

  const detail = evidence.slice(0, 8).join(' ');
  return {
    status: 'incomplete',
    reason: detail || 'The mission could not be completed automatically because required work or deliverables remain unresolved.',
  };
}
