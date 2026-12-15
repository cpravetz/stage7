import type { FeedEvent } from '../../stores/feedStore';
import { agentLabel } from './agentRoles';
import { interactionQuestionText, stripAskUserMarker, stripSecretPrefix } from './interaction';
import {
  isAgentConversationPayload,
  isInternalReasoning,
  isJsonPayload,
  stripInternalReasoning,
} from './sanitization';

export interface TranscriptLine {
  kind: 'text' | 'tool' | 'plan' | 'task';
  type: string;
  text: string;
  approval?: { phaseId: string; question: string };
  metadata?: Record<string, unknown>;
}

export interface TranscriptTurn {
  id: string;
  role: 'user' | 'assistant' | 'system';
  label: string;
  timestamp: number;
  lines: TranscriptLine[];
}

const MAX_PLANNER_PROGRESS_LINES = 12;

import { friendlyToolMessage } from './transcriptToolMessage';

function friendlyTaskMessage(value: string): string {
  const cleaned = stripInternalReasoning(value);
  if (!cleaned || isAgentConversationPayload(cleaned)) {
    return 'I could not verify this step yet, so I am checking another approved way to finish it.';
  }
  const withReason = (reason: string): string => {
    const separator = cleaned.indexOf(' — ');
    return separator >= 0 ? `${cleaned.slice(0, separator)} — ${reason}` : reason;
  };
  if (/Agent response validation failed|verified external[- ]operation receipt|artifact section|missing (?:expected )?(?:artifact|receipt)/i.test(cleaned)) {
    return withReason('I could not verify this step yet, so I am checking another approved way to finish it.');
  }
  if (/did not complete a verified action|could not verify all required task results/i.test(cleaned)) {
    return withReason('I could not verify this step yet, so I am checking another approved way to finish it.');
  }
  if (isInternalReasoning(cleaned)) {
    return withReason('I could not verify this step yet, so I am checking another approved way to finish it.');
  }
  return cleaned;
}

function friendlyMonologueMessage(value: string): string {
  if (/\b(?:missing|unavailable|not configured)\b.{0,80}\b(?:tool|service|credential|configuration)\b/i.test(value)) {
    return 'I am checking whether an approved service or setup is available.';
  }
  if (/\b(?:review|verify|evidence|receipt|artifact)\b/i.test(value)) {
    return 'I am checking the results before continuing.';
  }
  return 'Working on the requested task.';
}

function friendlyTaskOutput(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (/^Task output is incomplete:\s*Agent response validation failed/i.test(trimmed)) {
    return 'I could not verify this step yet, so I am checking another approved way to finish it.';
  }
  if (/^\s*\{\s*"satisfied"\s*:/i.test(trimmed)) {
    return 'I reviewed the completed work and am addressing the remaining gap.';
  }
  const readable = stripInternalReasoning(trimmed);
  if (!readable || isJsonPayload(readable) || isAgentConversationPayload(readable) || isInternalReasoning(readable)) return '';
  return readable;
}

function friendlyPlanMessage(type: string, value: string): string {
  if (
    type === 'phase_plan_amended'
    && /verified external[- ]operation receipt|system-action-receipts|artifact section|did not complete a verified action/i.test(value)
  ) {
    return 'I could not confirm that the requested action was completed, so I am checking another approved way to finish it.';
  }
  return value;
}

function collapsePlannerProgress(turns: TranscriptTurn[]): TranscriptTurn[] {
  const progressIndexes = turns.flatMap((turn, index) =>
    turn.label === 'Planner' && turn.lines.some((line) => line.type === 'planner_progress')
      ? [index]
      : [],
  );
  if (progressIndexes.length <= MAX_PLANNER_PROGRESS_LINES) return turns;

  const collapsed = progressIndexes.slice(0, progressIndexes.length - MAX_PLANNER_PROGRESS_LINES);
  const dropped = collapsed.length;
  const firstTurn = turns[collapsed[0]];
  const summaryTurn: TranscriptTurn = {
    ...firstTurn,
    id: `${firstTurn.id}-collapsed`,
    lines: [{
      kind: 'text',
      type: 'planner_progress',
      text: `${dropped} earlier planning update${dropped === 1 ? '' : 's'}`,
    }],
  };
  const collapsedIndexes = new Set(collapsed);
  return turns.flatMap((turn, index) =>
    index === collapsed[0]
      ? [summaryTurn]
      : collapsedIndexes.has(index)
        ? []
        : [turn],
  );
}

/**
 * The resume milestone stays in the event list so an earlier review issue is
 * not resurrected, but it is not conversation: drop a resumed turn that only
 * repeats the resume/planning announcement. A resumed turn that carries real
 * content (an agent reply) is kept. Missions still running (older records have
 * no marker) lose the bare milestone only; the planning chatter is dropped by
 * mergeResumeMilestones.
 */
function isResumeOnlyTurn(turn: TranscriptTurn): boolean {
  const line = turn.lines[0];
  if (turn.role !== 'system' || turn.lines.length !== 1 || !line) return false;
  return line.type === 'mission_resumed' && line.metadata?.resumeAnnouncement === true;
}

type StartTurn = (
  role: TranscriptTurn['role'],
  label: string,
  ts: number,
  idHint: string,
) => TranscriptTurn;

function addUserTurn(startTurn: StartTurn, evt: FeedEvent, type: string, ts: number): void {
  const turn = startTurn('user', 'You', ts, evt.id);
  turn.lines.push({ kind: 'text', type, text: evt.message });
}

function addInteractionTurn(
  startTurn: StartTurn,
  evt: FeedEvent,
  type: string,
  ts: number,
  data: Record<string, unknown>,
): void {
  const label = agentLabel(data) || (type === 'permission_required' ? 'Mission' : 'Agent');
  const turn = startTurn('assistant', label, ts, evt.id);
  turn.lines.push({ kind: 'text', type, text: interactionQuestionText(evt) });
}

function addUserInputResolvedTurn(
  startTurn: StartTurn,
  evt: FeedEvent,
  type: string,
  ts: number,
  data: Record<string, unknown>,
): void {
  const response = typeof data.response === 'string' && data.response.trim()
    ? data.response.trim()
    : typeof evt.message === 'string' && evt.message.trim()
      ? evt.message.trim()
      : 'Input provided.';
  const turn = startTurn('user', 'You', ts, evt.id);
  turn.lines.push({ kind: 'text', type, text: response });
}

function addPlanTurn(
  startTurn: StartTurn,
  evt: FeedEvent,
  type: string,
  ts: number,
  data: Record<string, unknown>,
): void {
  const label = type === 'planner_started' || type === 'planner_progress' || type === 'plan_generated'
    ? 'Planner'
    : agentLabel(data) || 'Mission Director';
  const turn = startTurn('assistant', label, ts, evt.id);
  turn.lines.push({ kind: 'plan', type, text: friendlyPlanMessage(type, evt.message) });
}

function addTaskTurn(
  startTurn: StartTurn,
  evt: FeedEvent,
  type: string,
  ts: number,
  data: Record<string, unknown>,
): void {
  const label = agentLabel(data) || 'Agent';
  const turn = startTurn('assistant', label, ts, evt.id);
  turn.lines.push({ kind: 'task', type, text: friendlyTaskMessage(evt.message) });
  if ((type === 'task_completed' || type === 'task_incomplete') && typeof data.output === 'string') {
    const outputText = friendlyTaskOutput(data.output);
    if (outputText) {
      turn.lines.push({
        kind: 'text',
        type: 'task_output',
        text: outputText.slice(0, 8_000),
      });
    }
  }
}

function addToolOrMonologueTurn(
  startTurn: StartTurn,
  evt: FeedEvent,
  type: string,
  ts: number,
  data: Record<string, unknown>,
): void {
  const turn = startTurn('assistant', agentLabel(data) || 'Agent', ts, evt.id);
  turn.lines.push({
    kind: type === 'tool' ? 'tool' : 'text',
    type,
    text: type === 'tool'
      ? friendlyToolMessage(evt.message)
      : friendlyMonologueMessage(evt.message),
  });
}

function addAgentTurn(
  startTurn: StartTurn,
  evt: FeedEvent,
  type: string,
  ts: number,
  data: Record<string, unknown>,
): void {
  const label = agentLabel(data) || (type === 'agent_delegation' ? 'Mission Director' : 'Agent');
  const turn = startTurn('assistant', label, ts, evt.id);
  const rawText = stripSecretPrefix(stripAskUserMarker(String(evt.message || '').trim()));
  const text = isJsonPayload(rawText) ? '' : stripInternalReasoning(rawText);
  turn.lines.push({ kind: 'text', type, text: text || type.replace(/^agent_/, 'Agent ') });
}

function addMissionTurn(
  startTurn: StartTurn,
  evt: FeedEvent,
  type: string,
  ts: number,
  data: Record<string, unknown>,
): void {
  const turn = startTurn('system', 'Mission', ts, evt.id);
  const line: TranscriptLine = { kind: 'text', type, text: evt.message };
  if (type === 'mission_resumed' && data.resumeAnnouncement === true) {
    line.metadata = { resumeAnnouncement: true };
  }
  if (type === 'approval_requested') {
    line.approval = {
      phaseId: (data.phaseId as string) || '',
      question: (data.question as string) || evt.message,
    };
  }
  turn.lines.push(line);
}

function addFallbackTurn(
  startTurn: StartTurn,
  evt: FeedEvent,
  type: string,
  ts: number,
  data: Record<string, unknown>,
): void {
  const rawText = stripSecretPrefix(stripAskUserMarker(
    typeof evt.message === 'string' ? evt.message : String(evt.message ?? ''),
  ));
  if (isJsonPayload(rawText)) return;
  const text = stripInternalReasoning(rawText);
  if (!text) return;
  const turn = startTurn(type === 'assistant' ? 'assistant' : 'system', type === 'assistant' ? agentLabel(data) || 'Assistant' : 'Mission', ts, evt.id);
  turn.lines.push({ kind: 'text', type, text });
}

const PLAN_EVENT_TYPES = new Set([
  'planner_started',
  'planner_progress',
  'plan_generated',
  'phase_started',
  'phase_completed',
  'phase_approved',
  'phase_rejected',
  'phase_plan_amended',
  'clarification_needed',
]);

const AGENT_EVENT_TYPES = new Set([
  'agent_delegation',
  'agent_acknowledgement',
  'agent_response',
  'agent_error',
]);

const MISSION_EVENT_TYPES = new Set([
  'mission_started',
  'mission_completed',
  'mission_failed',
  'mission_incomplete',
  'mission_needs_review',
  'mission_canceled',
  'mission_paused',
  'mission_resumed',
  'approval_requested',
  'approval_approved',
  'approval_rejected',
]);

type TranscriptEventKind =
  | 'user'
  | 'interaction'
  | 'userInputResolved'
  | 'plan'
  | 'task'
  | 'toolOrMonologue'
  | 'agent'
  | 'mission'
  | 'fallback';

function classifyTranscriptEvent(type: string): TranscriptEventKind {
  if (type === 'user' || type === 'user_message') return 'user';
  if (type === 'question_asked' || type === 'permission_required') return 'interaction';
  if (type === 'user_input_resolved') return 'userInputResolved';
  if (PLAN_EVENT_TYPES.has(type)) return 'plan';
  if (type.startsWith('task_')) return 'task';
  if (type === 'tool' || type === 'monologue') return 'toolOrMonologue';
  if (AGENT_EVENT_TYPES.has(type)) return 'agent';
  if (MISSION_EVENT_TYPES.has(type)) return 'mission';
  return 'fallback';
}

function appendTranscriptEvent(startTurn: StartTurn, evt: FeedEvent): void {
  const type = String(evt.type);
  const ts = evt.timestamp || Date.now();
  const data = evt.metadata || {};
  switch (classifyTranscriptEvent(type)) {
    case 'user':
      addUserTurn(startTurn, evt, type, ts);
      return;
    case 'interaction':
      addInteractionTurn(startTurn, evt, type, ts, data);
      return;
    case 'userInputResolved':
      addUserInputResolvedTurn(startTurn, evt, type, ts, data);
      return;
    case 'plan':
      addPlanTurn(startTurn, evt, type, ts, data);
      return;
    case 'task':
      addTaskTurn(startTurn, evt, type, ts, data);
      return;
    case 'toolOrMonologue':
      addToolOrMonologueTurn(startTurn, evt, type, ts, data);
      return;
    case 'agent':
      addAgentTurn(startTurn, evt, type, ts, data);
      return;
    case 'mission':
      addMissionTurn(startTurn, evt, type, ts, data);
      return;
    default:
      addFallbackTurn(startTurn, evt, type, ts, data);
  }
}

export function buildTranscript(events: FeedEvent[]): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  const orderedEvents = events
    .map((event, index) => ({ event, index }))
    .sort((left, right) => left.event.timestamp - right.event.timestamp || left.index - right.index)
    .map(({ event }) => event);

  const startTurn: StartTurn = (role, label, ts, idHint) => {
    const t: TranscriptTurn = {
      id: `${idHint}-${ts}`,
      role,
      label,
      timestamp: ts,
      lines: [],
    };
    turns.push(t);
    return t;
  };

  for (const evt of orderedEvents) appendTranscriptEvent(startTurn, evt);

  return collapsePlannerProgress(turns.filter((turn) => !isResumeOnlyTurn(turn)));
}
