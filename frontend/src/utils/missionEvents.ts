import type { FeedEvent } from '../stores/feedStore';

/**
 * Agent runtime internals (tool manifests, execution receipts, reviewer
 * instructions) are reasoning addressed to other agents, not conversation.
 * The same policy lives in `shared/src/utils/agentMessages.ts` for the
 * services; the browser bundle keeps its own copy because the shared workspace
 * is CommonJS and cannot be named-imported by the Vite build.
 */
const INTERNAL_REASONING_PATTERNS: RegExp[] = [
  /\bthe phase reviewer\b/i,
  /\bsteps that ran\b/i,
  /\baction receipt\b/i,
  /\bvalidation failed\b/i,
  /\bcapability resolution\b/i,
  /\bbounded repair\b/i,
  /\boriginal failure\b/i,
  /\bexecution failed\b/i,
  /\btoolId\b/,
  /\btraceback \(most recent call last\)/i,
  /\bmoduleNotFoundError\b/i,
  /\btask output is incomplete\b/i,
];

export function isJsonPayload(value: string): boolean {
  const trimmed = (value || '').trim();
  if (!trimmed || !/^[[{]/.test(trimmed)) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Index of the bracket that closes the JSON value starting at `start`, or -1.
 * String literals and escapes are skipped so braces inside strings do not
 * confuse the scan.
 */
function findJsonBlockEnd(value: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < value.length; index++) {
    const char = value[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{' || char === '[') stack.push(char === '{' ? '}' : ']');
    else if (char === '}' || char === ']') {
      if (stack.pop() !== char) return -1;
      if (stack.length === 0) return index;
    }
  }
  return -1;
}

/**
 * Removes structured JSON payloads embedded in agent text. Agent replies are
 * prose; a JSON object or array in a reply is internal data (a tool manifest,
 * plan, receipt, or action), never something to show a person.
 */
export function stripStructuredPayloads(value: string): string {
  if (!value) return '';
  let result = '';
  let index = 0;
  while (index < value.length) {
    const char = value[index];
    if (char === '{' || char === '[') {
      const end = findJsonBlockEnd(value, index);
      if (end > index) {
        const candidate = value.slice(index, end + 1);
        if (isJsonPayload(candidate)) {
          result += ' ';
          index = end + 1;
          continue;
        }
      }
    }
    result += char;
    index++;
  }
  return result.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

export function isInternalReasoning(value: string): boolean {
  return INTERNAL_REASONING_PATTERNS.some((marker) => marker.test(value));
}

/**
 * True for any structured JSON payload authored by an agent. Agent-to-user
 * conversation is prose; JSON is always internal transport (a tool manifest,
 * plan, receipt, action, or execution record) regardless of its keys. Key
 * sniffing previously let tool manifests named with `id`/`name`/`inputSchema`
 * reach the conversation as raw JSON dumps.
 */
export function isAgentConversationPayload(value: string): boolean {
  return isJsonPayload(value);
}

export function stripInternalReasoning(value: string): string {
  return stripStructuredPayloads((value || '')
    .replace(/```(?:json|javascript|ts|typescript)?\s*[\s\S]*?```/gi, ' '))
    .replace(/\n?\s*\[\s*\{?\s*\\?"toolId\\?"[\s\S]*$/i, '')
    .replace(/\s*Looking up tools, creating tools, or handing work off to another agent does not count as completing that action\.?/gi, '')
    .replace(/\s*Steps that ran:[\s\S]*$/i, '')
    .replace(/\s*The phase reviewer should use this blocker to regroup the task\.?/gi, '')
    .replace(/\s+—\s*$/, '')
    .trim();
}

export interface SanitizedAgentMessage {
  text: string;
  suppressed: boolean;
}

export function sanitizeAgentMessage(
  value: unknown,
  fallback = 'An Agent completed a step without a user-facing message.',
): SanitizedAgentMessage {
  if (typeof value !== 'string') return { text: fallback, suppressed: true };
  const trimmed = value.trim();
  if (!trimmed) return { text: '', suppressed: false };
  if (isAgentConversationPayload(trimmed)) return { text: fallback, suppressed: true };
  const cleaned = stripInternalReasoning(trimmed);
  if (!cleaned || isInternalReasoning(cleaned)) return { text: fallback, suppressed: true };
  return { text: cleaned, suppressed: false };
}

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

const FAILURE_LIFECYCLE_TYPES = new Set([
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
const MILESTONE_EVENT_TYPES = new Set([
  'mission_started',
  'mission_completed',
  'mission_failed',
  'mission_canceled',
  'mission_incomplete',
  'mission_needs_review',
  'mission_resumed',
]);

const FAILURE_LABELS: Record<string, string> = {
  mission_failed: 'Mission failed',
  mission_canceled: 'Mission canceled',
  mission_incomplete: 'Mission incomplete',
  mission_needs_review: 'Mission needs review',
  task_failed: 'Task failed',
  task_incomplete: 'Task incomplete',
};

function toTimestamp(value: string | number | undefined): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

function eventPhaseId(event: FeedEvent): string | undefined {
  const phaseId = event.metadata?.phaseId;
  return typeof phaseId === 'string' ? phaseId : undefined;
}

function eventTaskId(event: FeedEvent): string | undefined {
  const taskId = event.metadata?.taskId;
  return typeof taskId === 'string' ? taskId : undefined;
}

/**
 * "assistant" is reserved for Assistants built on the ADK. Mission Agents must
 * never be labelled "assistant", so that role is canonicalized to the mission
 * executor and known mission roles map to human-readable names.
 */
const RESERVED_AGENT_ROLE_ALIASES: Record<string, string> = {
  assistant: 'mission-executor',
};

const MISSION_AGENT_ROLE_LABELS: Record<string, string> = {
  planner: 'Mission Planner',
  'mission-director': 'Mission Director',
  director: 'Mission Director',
  'phase-reviewer': 'Phase Reviewer',
  'phase-review': 'Phase Reviewer',
  'mission-evaluator': 'Mission Evaluator',
  'mission-executor': 'Mission Executor',
  executor: 'Mission Executor',
};

export function canonicalAgentRoleKey(role: string): string {
  return role
    .replace(/[_-]+/g, ' ')
    .replace(/(?:\s+Agent)+$/i, '')
    .trim()
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function missionAgentRoleLabel(role: string): string {
  const key = canonicalAgentRoleKey(role);
  const canonical = RESERVED_AGENT_ROLE_ALIASES[key] || key;
  if (MISSION_AGENT_ROLE_LABELS[canonical]) return MISSION_AGENT_ROLE_LABELS[canonical];
  const stripped = role.replace(/[_-]+/g, ' ').replace(/(?:\s+Agent)+$/i, '').trim();
  if (!stripped) return 'Agent';
  return `${stripped.replace(/\b\w/g, (letter) => letter.toLocaleUpperCase())} Agent`;
}

export function agentDisplayName(name: string): string {
  const key = canonicalAgentRoleKey(name);
  const alias = RESERVED_AGENT_ROLE_ALIASES[key];
  if (alias) return MISSION_AGENT_ROLE_LABELS[alias];
  return name.trim();
}

function agentLabel(metadata: Record<string, unknown>): string | undefined {
  if (typeof metadata.agentName === 'string' && metadata.agentName.trim()) {
    return agentDisplayName(metadata.agentName.trim());
  }
  if (typeof metadata.agentRole === 'string' && metadata.agentRole.trim()) {
    return missionAgentRoleLabel(metadata.agentRole.trim());
  }
  return undefined;
}

/**
 * Builds the ordered event list of a mission.
 *
 * The mission room receives the real mission events (persisted by the
 * artifacts service and streamed over the websocket) plus a few events that
 * are derived from the persisted mission state. The derived events are only
 * fallbacks: when the real event exists, the derived copy is dropped so a
 * milestone is never listed twice.
 */
export function buildMissionEvents(options: {
  missionId: string;
  liveEvents: FeedEvent[];
  detail?: MissionEventDetail | null;
  plan?: MissionEventPlan | null;
  phaseOutputs?: MissionEventPhaseOutput[];
}): FeedEvent[] {
  const { missionId, liveEvents, detail, plan, phaseOutputs = [] } = options;
  const live = liveEvents.filter((event) => event.missionId === missionId);
  const derived: FeedEvent[] = [];

  const hasLive = (types: string[], match?: (event: FeedEvent) => boolean): boolean =>
    live.some(
      (event) => types.includes(String(event.type)) && (!match || match(event)),
    );

  const startedAt = toTimestamp(detail?.startedAt) ?? Date.now();
  const input = detail?.input as { prompt?: string; metadata?: Record<string, unknown> } | undefined;
  const isRestarted = Boolean(input?.metadata?.retriedFrom);

  const originalPrompt = detail?.input?.prompt;
  if (originalPrompt && !hasLive(['user', 'user_message'], (event) => event.message === originalPrompt)) {
    derived.push({
      id: `derived-user-prompt-${startedAt}`,
      type: 'user',
      source: 'user',
      message: originalPrompt,
      timestamp: startedAt,
      missionId,
    });
  }

  if (!hasLive(['mission_started'])) {
    derived.push({
      id: `derived-mission-started-${startedAt}`,
      type: 'mission_started',
      source: 'orchestrator',
      message: isRestarted ? 'Mission restarted' : 'Mission started',
      timestamp: startedAt,
      missionId,
    });
  }

  const hasLivePlannerStarted = hasLive(['planner_started']);
  const hasLivePlanGenerated = hasLive(['plan_generated']);
  const planPhases = plan?.phases || [];

  if (plan && planPhases.length > 0) {
    if (!hasLivePlannerStarted) {
      derived.push({
        id: `derived-planner-started-${startedAt + 1}`,
        type: 'planner_started',
        source: 'orchestrator',
        message: `Planning: ${plan.summary || 'mission plan'}`,
        timestamp: startedAt + 1,
        missionId,
        metadata: { agentId: `agent-${missionId}-planner`, agentName: 'Mission Planner', agentRole: 'planner' },
      });
    }
    if (!hasLivePlanGenerated) {
      derived.push({
        id: `derived-plan-generated-${startedAt + 2}`,
        type: 'plan_generated',
        source: 'orchestrator',
        message: `Plan generated (${planPhases.length} phases)`,
        timestamp: startedAt + 2,
        missionId,
      });
    }
  } else if (detail?.status === 'running' && !hasLivePlannerStarted) {
    derived.push({
      id: `derived-planner-started-${startedAt + 1}`,
      type: 'planner_started',
      source: 'orchestrator',
      message: 'The planning agent is developing a plan for this mission.',
      timestamp: startedAt + 1,
      missionId,
      metadata: {
        agentId: `agent-${missionId}-planner`,
        agentName: 'Mission Planner',
        agentRole: 'planner',
        status: 'planning',
      },
    });
  }

  const taskTitleById = new Map<string, string>();
  for (const phase of planPhases) {
    for (const task of phase.tasks || []) {
      if (task.title) taskTitleById.set(task.id, task.title);
    }
  }
  const taskLabel = (taskId: string): string => {
    const title = taskTitleById.get(taskId);
    const friendly = userFacingTaskTitle(title, taskId);
    return friendly.length > 80 ? `${friendly.slice(0, 77)}…` : friendly;
  };

  let phases = phaseOutputs;
  if (phases.length === 0 && planPhases.length > 0) {
    phases = planPhases.map((phase) => ({
      phaseId: phase.id,
      name: phase.name,
      status: phase.status || (detail?.status === 'completed' ? 'completed' : 'planned'),
      tasks: (phase.tasks || []).map((task) => ({
        taskId: task.id,
        status: task.status || 'planned',
        output: task.output,
      })),
    }));
  }

  for (const phase of phases) {
    const phaseStartedAt = toTimestamp((phase as { startedAt?: string | number }).startedAt) ?? startedAt;
    const phaseCompletedAt = toTimestamp((phase as { completedAt?: string | number }).completedAt) ?? phaseStartedAt + 1000;
    const hasLivePhaseStarted = hasLive(['phase_started'], (event) => eventPhaseId(event) === phase.phaseId);
    const hasLivePhaseCompleted = hasLive(['phase_completed'], (event) => eventPhaseId(event) === phase.phaseId);

    if (
      !hasLivePhaseStarted
      && (phase.status === 'in_progress'
        || phase.status === 'completed'
        || phase.status === 'awaiting_approval'
        || phase.status === 'approved')
    ) {
      derived.push({
        id: `derived-phase-started-${phase.phaseId}`,
        type: 'phase_started',
        source: 'orchestrator',
        message: `Phase started: ${phase.name || phase.phaseId}`,
        timestamp: phaseStartedAt,
        missionId,
        metadata: { phaseId: phase.phaseId, phaseName: phase.name },
      });
    }

    let taskCursor = phaseStartedAt + 1;
    for (const task of phase.tasks || []) {
      const taskCompletedAt = toTimestamp((task as { completedAt?: string | number }).completedAt) ?? taskCursor;
      const hasLiveTask = hasLive(
        ['task_started', 'task_completed', 'task_incomplete', 'task_failed'],
        (event) => eventPhaseId(event) === phase.phaseId && eventTaskId(event) === task.taskId,
      );
      const derivedTaskType = task.status === 'completed'
        ? 'task_completed'
        : task.status === 'incomplete'
          ? 'task_incomplete'
        : task.status === 'failed'
          ? 'task_failed'
        : task.status === 'in_progress'
          ? 'task_started'
          : undefined;
      if (!hasLiveTask && derivedTaskType) {
        derived.push({
          id: `derived-task-${phase.phaseId}-${task.taskId}`,
          type: derivedTaskType,
          source: 'orchestrator',
          message: `${derivedTaskType === 'task_failed' ? 'Task failed' : derivedTaskType === 'task_incomplete' ? 'Task incomplete' : derivedTaskType === 'task_started' ? 'Task started' : 'Task completed'}: ${taskLabel(task.taskId)}`,
          timestamp: taskCompletedAt,
          missionId,
          metadata: { phaseId: phase.phaseId, taskId: task.taskId, output: task.output },
        });
      }
      taskCursor = taskCompletedAt + 1;
    }

    if (
      !hasLivePhaseCompleted
      && (phase.status === 'completed' || phase.status === 'awaiting_approval' || phase.status === 'approved')
    ) {
      derived.push({
        id: `derived-phase-completed-${phase.phaseId}`,
        type: 'phase_completed',
        source: 'orchestrator',
        message: `Phase completed: ${phase.name || phase.phaseId}`,
        timestamp: phaseCompletedAt,
        missionId,
        metadata: { phaseId: phase.phaseId, phaseName: phase.name },
      });
    }
  }

  if (detail?.status === 'completed') {
    const completedAt = toTimestamp(detail?.completedAt) ?? startedAt + 1000;
    if (!hasLive(['mission_completed'])) {
      derived.push({
        id: `derived-mission-completed-${completedAt}`,
        type: 'mission_completed',
        source: 'orchestrator',
        message: 'Mission completed',
        timestamp: completedAt,
        missionId,
      });
    }
  } else if (detail?.status === 'failed' || detail?.status === 'canceled') {
    const failedAt = toTimestamp(detail?.completedAt) ?? startedAt + 1000;
    if (!hasLive(['mission_failed', 'mission_canceled'])) {
      derived.push({
        id: `derived-mission-failed-${failedAt}`,
        type: 'mission_failed',
        source: 'orchestrator',
        message: `Mission ${detail.status}: ${friendlyMissionError(detail.error || '')}`.trim(),
        timestamp: failedAt,
        missionId,
        metadata: { error: detail.error },
      });
    }
  } else if (detail?.status === 'awaiting_review') {
    const completedAt = toTimestamp(detail.completedAt) ?? startedAt + 1000;
    if (!hasLive(['mission_needs_review'])) {
      const gaps = Array.from(new Set(detail.output?.outputs?.gaps || []));
      const outputs = detail.output?.outputs;
      const reviewData = {
        gaps,
        reviewStatus: outputs?.status,
        reason: outputs?.reason,
        taskTitle: outputs?.pendingInteraction?.taskTitle,
        toolName: outputs?.pendingInteraction?.permission?.toolName,
      };
      derived.push({
        id: `derived-mission-needs-review-${completedAt}`,
        type: 'mission_needs_review',
        source: 'orchestrator',
        message: missionReviewMessage(reviewData),
        timestamp: completedAt,
        missionId,
        metadata: reviewData,
      });
    }
  } else if (detail?.status === 'incomplete') {
    const completedAt = toTimestamp(detail.completedAt) ?? startedAt + 1000;
    if (!hasLive(['mission_incomplete'])) {
      const gaps = Array.from(new Set(detail.output?.outputs?.gaps || []));
      derived.push({
        id: `derived-mission-incomplete-${completedAt}`,
        type: 'mission_incomplete',
        source: 'orchestrator',
        message: 'Mission not finished yet. Resume it to continue working through the remaining steps.',
        timestamp: completedAt,
        missionId,
        metadata: gaps.length > 0 ? { gaps } : undefined,
      });
    }
  }

  const merged = new Map<string, FeedEvent>();
  for (const event of derived) merged.set(event.id, event);
  for (const event of live) {
    const key = event.id || `${event.type}-${event.timestamp}-${event.source || ''}`;
    if (!merged.has(key)) merged.set(key, event);
  }

  let events = Array.from(merged.values());
  events = dedupeTaskEvents(events);
  events = dedupePlannerProgress(events);
  events = dedupePlannerAndReasoningEvents(events);
  events = dedupeQuestionAsked(events);
  events = dedupeUserInputResolved(events);
  events.sort((left, right) => left.timestamp - right.timestamp);
  events = mergeResumeMilestones(events, detail?.status);
  events = listMilestonesOnce(events);
  events = dedupeTerminalAndApprovalEvents(events, detail?.status);

  // A retried/restarted mission announces its start again; surface that so the
  // room reads "Mission restarted" instead of "Mission started".
  if (isRestarted) {
    events = events.map((event) =>
      event.type === 'mission_started'
        ? { ...event, message: 'Mission restarted' }
        : event,
    );
  }

  // Strict chronological order: oldest first, newest at the bottom.
  events.sort((left, right) => left.timestamp - right.timestamp);
  if (detail?.status === 'awaiting_review') {
    let index = -1;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'mission_needs_review') {
        index = i;
        break;
      }
    }
    const event = events[index];
    if (event && !Array.isArray(event.metadata?.gaps)) {
      const outputs = detail.output?.outputs;
      const reviewData = {
        ...event.metadata,
        gaps: outputs?.gaps || [],
        reviewStatus: outputs?.status,
        reason: outputs?.reason || event.metadata?.reason,
        taskTitle: outputs?.pendingInteraction?.taskTitle,
        toolName: outputs?.pendingInteraction?.permission?.toolName,
      };
      events[index] = { ...event, message: missionReviewMessage(reviewData), metadata: reviewData };
    }
  }
  return applyMissionError(events, detail?.error);
}

/**
 * Deduplicate task_completed/task_failed events by phaseId+taskId keeping the latest timestamp.
 */
function dedupeTaskEvents(events: FeedEvent[]): FeedEvent[] {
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
function dedupePlannerProgress(events: FeedEvent[]): FeedEvent[] {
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
function dedupeTerminalAndApprovalEvents(events: FeedEvent[], status?: string): FeedEvent[] {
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
function mergeResumeMilestones(events: FeedEvent[], status?: string): FeedEvent[] {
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

/**
 * Keeps only the first occurrence of planner_started and plan_generated per
 * mission, and the first occurrence of each distinct monologue message. This
 * prevents a mission that is re-fetched or recovered from flooding the
 * conversation with duplicated planning and reasoning announcements.
 *
 * Dedupe key includes agent identity/role, phase/task context, kind/decision/id
 * from metadata when available, with stable timestamp bucket as fallback.
 */
function dedupePlannerAndReasoningEvents(events: FeedEvent[]): FeedEvent[] {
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
function dedupeQuestionAsked(events: FeedEvent[]): FeedEvent[] {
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
function dedupeUserInputResolved(events: FeedEvent[]): FeedEvent[] {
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
function listMilestonesOnce(events: FeedEvent[]): FeedEvent[] {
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
            } catch { /* inner payload not JSON — fall through to raw text */ }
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

function applyMissionError(events: FeedEvent[], missionError?: string): FeedEvent[] {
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

function isMachineReadable(value: string): boolean {
  return /^\s*[\[{]/.test(value);
}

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

function friendlyToolMessage(value: string): string {
  const raw = (value || '').trim();
  const uncertain = /The outcome of tool "([^"]+)" is uncertain; reconcile the recorded action before attempting another operation\.?/i;
  const uncertainMatch = raw.match(uncertain);
  const jsonStart = raw.search(/[\[{]/);
  const jsonCandidate = jsonStart >= 0 ? raw.slice(jsonStart) : raw;
  let parsed: unknown;
  if (isMachineReadable(jsonCandidate)) {
    try {
      parsed = JSON.parse(jsonCandidate);
    } catch {
      // ignore
    }
  }

  if (uncertainMatch || (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as Record<string, unknown>).outcomeUnknown === true)) {
    const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
    const nested = (v: unknown): Record<string, unknown> | undefined =>
      v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
    const tool = uncertainMatch?.[1]
      || (typeof record?.tool === 'string' ? record.tool : 'tool');
    const detailCandidates = [
      nested(nested(record?.output)?.output)?.error,
      nested(record?.output)?.error,
      record?.error,
      record?.message,
      record?.reason,
      nested(record?.output)?.message,
    ];
    let detail = '';
    for (const candidate of detailCandidates) {
      if (typeof candidate === 'string' && candidate.trim() && !/^\s*[\[{]/.test(candidate)) {
        detail = candidate.trim();
        break;
      }
    }
    return detail
      ? `The outcome of tool "${tool}" is uncertain; reconcile the recorded action before retrying. ${detail}`
      : `The outcome of tool "${tool}" is uncertain; reconcile the recorded action before retrying.`;
  }

  if (!isMachineReadable(raw)) {
    const readable = stripInternalReasoning(raw);
    return readable || 'Working on the requested task.';
  }
  try {
    const parsedValue: unknown = JSON.parse(raw);
    if (parsedValue && typeof parsedValue === 'object' && !Array.isArray(parsedValue)) {
      const tool = (parsedValue as Record<string, unknown>).tool;
      if (tool === '__list_tools') return 'Checking which services are available.';
      if (tool === '__create_tool') return 'Setting up a service for this task.';
      if (typeof tool === 'string' && tool.trim()) return 'Using a configured service to complete the requested step.';
    }
  } catch {
    return 'Working on the requested task.';
  }
  return 'Working on the requested task.';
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

const ASK_USER_MARKER = '__ASK_USER__:';

function stripAskUserMarker(text: string): string {
  if (!text.startsWith(ASK_USER_MARKER)) return text;
  try {
    const parsed = JSON.parse(text.slice(ASK_USER_MARKER.length));
    if (parsed && typeof parsed === 'object' && typeof (parsed as { question?: unknown }).question === 'string') {
      return String((parsed as { question: string }).question);
    }
  } catch {
    // fall through to plain-text strip below
  }
  return text.slice(ASK_USER_MARKER.length);
}

function stripSecretPrefix(text: string): string {
  return text.replace(/^\s*\[secret:[a-z0-9_-]+\]\s*/i, '');
}

export function interactionQuestionText(event: Pick<FeedEvent, 'type' | 'message' | 'metadata'>): string {
  const data = event.metadata || {};
  const rawQuestion = typeof data.question === 'string' && data.question.trim()
    ? data.question.trim()
    : typeof event.message === 'string' && event.message.trim()
      ? event.message.trim()
      : '';
  if (rawQuestion) {
    let question = stripAskUserMarker(rawQuestion).trim();
    const payloadStart = question.indexOf('{');
    const candidates = [question, ...(payloadStart >= 0 ? [question.slice(payloadStart)] : [])];
    for (const candidate of candidates) {
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const value = (parsed as Record<string, unknown>).question;
          if (typeof value === 'string' && value.trim()) {
            question = value.trim();
            break;
          }
        }
      } catch {
        // Plain-text questions are supported alongside structured question payloads.
      }
    }
    if (/"question"\s*:/.test(question)) question = '';
    question = stripSecretPrefix(question)
      .replace(/<\/?(?:your_previous_reply|system_feedback|task)>/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (question && !/^(?:\{|\[)/.test(question)) return question;
  }
  if (event.type === 'permission_required') {
    const permission = data.permission;
    if (permission && typeof permission === 'object' && typeof (permission as { explanation?: unknown }).explanation === 'string') {
      return stripSecretPrefix(String((permission as { explanation: string }).explanation).trim());
    }
    return 'An Agent is waiting for permission to use a tool.';
  }
  return 'An Agent needs information to continue.';
}

export function buildTranscript(events: FeedEvent[]): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  let current: TranscriptTurn | null = null;
  const orderedEvents = events
    .map((event, index) => ({ event, index }))
    .sort((left, right) => left.event.timestamp - right.event.timestamp || left.index - right.index)
    .map(({ event }) => event);

  const startTurn = (
    role: TranscriptTurn['role'],
    label: string,
    ts: number,
    idHint: string
  ): TranscriptTurn => {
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

  for (const evt of orderedEvents) {
    const type = String(evt.type);
    const ts = evt.timestamp || Date.now();
    const data = evt.metadata || {};
    if (type === 'user' || type === 'user_message') {
      current = startTurn('user', 'You', ts, evt.id);
      current.lines.push({ kind: 'text', type, text: evt.message });
      continue;
    }
    if (type === 'question_asked' || type === 'permission_required') {
      const label = agentLabel(data) || (type === 'permission_required' ? 'Mission' : 'Agent');
      current = startTurn('assistant', label, ts, evt.id);
      current.lines.push({ kind: 'text', type, text: interactionQuestionText(evt) });
      continue;
    }
    if (type === 'user_input_resolved') {
      const response = typeof data.response === 'string' && data.response.trim()
        ? data.response.trim()
        : typeof evt.message === 'string' && evt.message.trim()
          ? evt.message.trim()
          : 'Input provided.';
      current = startTurn('user', 'You', ts, evt.id);
      current.lines.push({ kind: 'text', type, text: response });
      continue;
    }
    if (
      type === 'planner_started' ||
      type === 'planner_progress' ||
      type === 'plan_generated' ||
      type === 'phase_started' ||
      type === 'phase_completed' ||
      type === 'phase_approved' ||
      type === 'phase_rejected' ||
      type === 'phase_plan_amended' ||
      type === 'clarification_needed'
    ) {
      const label = type === 'planner_started' || type === 'planner_progress' || type === 'plan_generated'
        ? 'Planner'
        : agentLabel(data) || 'Mission Director';
      current = startTurn('assistant', label, ts, evt.id);
      current.lines.push({ kind: 'plan', type, text: friendlyPlanMessage(type, evt.message) });
      continue;
    }
    if (type.startsWith('task_')) {
      const label = agentLabel(data) || 'Agent';
      current = startTurn('assistant', label, ts, evt.id);
      current.lines.push({ kind: 'task', type, text: friendlyTaskMessage(evt.message) });
      if ((type === 'task_completed' || type === 'task_incomplete') && typeof data.output === 'string') {
        const outputText = friendlyTaskOutput(data.output);
        if (outputText) {
          current.lines.push({
            kind: 'text',
            type: 'task_output',
            text: outputText.slice(0, 8_000),
          });
        }
      }
      continue;
    }
    if (type === 'tool' || type === 'monologue') {
      current = startTurn('assistant', agentLabel(data) || 'Agent', ts, evt.id);
      current.lines.push({
        kind: type === 'tool' ? 'tool' : 'text',
        type,
        text: type === 'tool'
          ? friendlyToolMessage(evt.message)
          : friendlyMonologueMessage(evt.message),
      });
      continue;
    }
    if (
      type === 'agent_delegation'
      || type === 'agent_acknowledgement'
      || type === 'agent_response'
      || type === 'agent_error'
    ) {
      const label = agentLabel(data) || (type === 'agent_delegation' ? 'Mission Director' : 'Agent');
      current = startTurn('assistant', label, ts, evt.id);
      const rawText = stripSecretPrefix(stripAskUserMarker(String(evt.message || '').trim()));
      const text = isJsonPayload(rawText) ? '' : stripInternalReasoning(rawText);
      current.lines.push({ kind: 'text', type, text: text || type.replace(/^agent_/, 'Agent ') });
      continue;
    }
    if (
      type === 'mission_started' ||
      type === 'mission_completed' ||
      type === 'mission_failed' ||
      type === 'mission_incomplete' ||
      type === 'mission_needs_review' ||
      type === 'mission_canceled' ||
      type === 'mission_paused' ||
      type === 'mission_resumed' ||
      type === 'approval_requested' ||
      type === 'approval_approved' ||
      type === 'approval_rejected'
    ) {
      current = startTurn('system', 'Mission', ts, evt.id);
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
      current.lines.push(line);
      continue;
    }
    const rawText = stripSecretPrefix(stripAskUserMarker(
      typeof evt.message === 'string' ? evt.message : String(evt.message ?? ''),
    ));
    if (isJsonPayload(rawText)) continue;
    const text = stripInternalReasoning(rawText);
    if (!text) continue;
    current = startTurn(type === 'assistant' ? 'assistant' : 'system', type === 'assistant' ? agentLabel(data) || 'Assistant' : 'Mission', ts, evt.id);
    current.lines.push({ kind: 'text', type, text });
  }

  return collapsePlannerProgress(turns.filter((turn) => !isResumeOnlyTurn(turn)));
}

export interface ModelUsageSummary {
  calls: number;
  tokens: number;
  estimatedCost: number;
}

export interface MissionExecutionSummary {
  wallMs: number;
  brainCalls: number;
  toolCalls: number;
  delegations: number;
  retries: number;
  pauses: number;
  stalledTurns: number;
  uncertainEffects: number;
}

export function userFacingTaskTitle(title: string | undefined, taskId?: string): string {
  // A title that is only the task's own internal id carries no human meaning;
  // fall through to the generic label rather than echoing an identifier.
  const rawTitle = (title || '').trim();
  const isBareIdentifier = Boolean(taskId) && (rawTitle === taskId || rawTitle === '');
  const cleaned = isBareIdentifier ? '' : rawTitle;
  if (
    /(?:resolve mission completion gaps|resolve phase gap|address phase gap|address remaining phase requirement|phase|mission-recovery|amendment|attempt\s+\d+)/i.test(cleaned)
  ) {
    return 'Complete the remaining mission requirement';
  }
  const withoutInternalIds = cleaned
    .replace(/\b(?:Biz[A-Za-z0-9_-]+:)?(?:phase|task|mission-recovery|amendment)-[A-Za-z0-9:_.-]+\b/gi, '')
    .replace(/\b(?:phase|task|attempt|review)-?\d+(?:-[A-Za-z0-9_-]+)?\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[:;\-\s]+|[:;\-\s]+$/g, '')
    .trim();
  if (withoutInternalIds) return withoutInternalIds.slice(0, 120);
  return 'Complete the remaining mission work';
}

function runMetricsFromEvent(event: FeedEvent): Record<string, unknown> | undefined {
  const data = event.metadata || {};
  if (data.runMetrics && typeof data.runMetrics === 'object' && !Array.isArray(data.runMetrics)) {
    return data.runMetrics as Record<string, unknown>;
  }
  const nested = data.data && typeof data.data === 'object' && !Array.isArray(data.data)
    ? data.data as Record<string, unknown>
    : undefined;
  if (nested?.runMetrics && typeof nested.runMetrics === 'object' && !Array.isArray(nested.runMetrics)) {
    return nested.runMetrics as Record<string, unknown>;
  }
  return undefined;
}

export function summarizeMissionExecution(events: FeedEvent[]): MissionExecutionSummary {
  const summary: MissionExecutionSummary = {
    wallMs: 0,
    brainCalls: 0,
    toolCalls: 0,
    delegations: 0,
    retries: 0,
    pauses: 0,
    stalledTurns: 0,
    uncertainEffects: 0,
  };
  for (const event of events) {
    if (!['task_completed', 'task_incomplete', 'task_failed'].includes(event.type)) continue;
    const metrics = runMetricsFromEvent(event);
    if (!metrics) continue;
    for (const key of ['wallMs', 'brainCalls', 'toolCalls', 'delegations', 'retries', 'pauses', 'stalledTurns', 'uncertainEffects'] as const) {
      const value = typeof metrics[key] === 'number'
        ? metrics[key] as number
        : Number(metrics[key]);
      if (Number.isFinite(value)) summary[key] += value;
    }
  }
  return summary;
}

/**
 * Aggregates the model usage recorded for a mission. The per-call cost events
 * are bookkeeping, not conversation, so they are summarized instead of listed.
 */
export function summarizeModelUsage(events: FeedEvent[]): ModelUsageSummary {
  let calls = 0;
  let tokens = 0;
  let estimatedCost = 0;
  for (const event of events) {
    if (event.type !== 'cost_estimate') continue;
    calls += 1;
    const data = event.metadata || {};
    const nested = data.data && typeof data.data === 'object' && !Array.isArray(data.data)
      ? (data.data as Record<string, unknown>)
      : undefined;
    const rawTokens = data.tokensUsed ?? nested?.tokensUsed;
    const tokensUsed = typeof rawTokens === 'number' ? rawTokens : Number(rawTokens);
    if (Number.isFinite(tokensUsed)) tokens += tokensUsed;
    const rawCost = data.estimatedCost ?? data.cost ?? nested?.estimatedCost ?? nested?.cost;
    const cost = typeof rawCost === 'number' ? rawCost : Number(rawCost);
    if (Number.isFinite(cost)) estimatedCost += cost;
  }
  return { calls, tokens, estimatedCost };
}
