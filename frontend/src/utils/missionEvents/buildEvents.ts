import type { FeedEvent } from '../../stores/feedStore';
import {
  dedupePlannerAndReasoningEvents,
  dedupePlannerProgress,
  dedupeQuestionAsked,
  dedupeTaskEvents,
  dedupeTerminalAndApprovalEvents,
  dedupeUserInputResolved,
  listMilestonesOnce,
  mergeResumeMilestones,
} from './dedupe';
import { eventPhaseId, eventTaskId, toTimestamp } from './eventTypes';
import type {
  MissionEventDetail,
  MissionEventPhaseOutput,
  MissionEventPlan,
  MissionEventPlanPhase,
} from './eventTypes';
import { applyMissionError, friendlyMissionError, missionReviewMessage } from './errorReview';
import { userFacingTaskTitle } from './taskTitle';

type HasLive = (types: string[], match?: (event: FeedEvent) => boolean) => boolean;

function deriveUserAndStartEvents(
  missionId: string,
  detail: MissionEventDetail | null | undefined,
  startedAt: number,
  isRestarted: boolean,
  hasLive: HasLive,
): FeedEvent[] {
  const derived: FeedEvent[] = [];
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
  return derived;
}

function derivePlannerEvents(
  missionId: string,
  plan: MissionEventPlan | null | undefined,
  detail: MissionEventDetail | null | undefined,
  startedAt: number,
  hasLive: HasLive,
): FeedEvent[] {
  const derived: FeedEvent[] = [];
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
  return derived;
}

function buildTaskLabel(planPhases: MissionEventPlanPhase[]): (taskId: string) => string {
  const taskTitleById = new Map<string, string>();
  for (const phase of planPhases) {
    for (const task of phase.tasks || []) {
      if (task.title) taskTitleById.set(task.id, task.title);
    }
  }
  return (taskId: string): string => {
    const title = taskTitleById.get(taskId);
    const friendly = userFacingTaskTitle(title, taskId);
    return friendly.length > 80 ? `${friendly.slice(0, 77)}…` : friendly;
  };
}

function resolvePhases(
  planPhases: MissionEventPlanPhase[],
  phaseOutputs: MissionEventPhaseOutput[],
  detail: MissionEventDetail | null | undefined,
): MissionEventPhaseOutput[] {
  if (phaseOutputs.length > 0) return phaseOutputs;
  if (planPhases.length === 0) return phaseOutputs;
  return planPhases.map((phase) => ({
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

function derivePhaseEvents(
  missionId: string,
  phases: MissionEventPhaseOutput[],
  startedAt: number,
  hasLive: HasLive,
  taskLabel: (taskId: string) => string,
): FeedEvent[] {
  const derived: FeedEvent[] = [];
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
  return derived;
}

function deriveTerminalEvents(
  missionId: string,
  detail: MissionEventDetail | null | undefined,
  startedAt: number,
  hasLive: HasLive,
): FeedEvent[] {
  const derived: FeedEvent[] = [];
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
  return derived;
}

function mergeAndDedupeEvents(
  derived: FeedEvent[],
  live: FeedEvent[],
  detail: MissionEventDetail | null | undefined,
): FeedEvent[] {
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
  return events;
}

function applyAwaitingReviewPatch(
  events: FeedEvent[],
  detail: MissionEventDetail | null | undefined,
): FeedEvent[] {
  if (detail?.status !== 'awaiting_review') return events;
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
  return events;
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

  const hasLive: HasLive = (types, match) =>
    live.some(
      (event) => types.includes(String(event.type)) && (!match || match(event)),
    );

  const startedAt = toTimestamp(detail?.startedAt) ?? Date.now();
  const input = detail?.input as { prompt?: string; metadata?: Record<string, unknown> } | undefined;
  const isRestarted = Boolean(input?.metadata?.retriedFrom);
  const planPhases = plan?.phases || [];

  const derived: FeedEvent[] = [
    ...deriveUserAndStartEvents(missionId, detail, startedAt, isRestarted, hasLive),
    ...derivePlannerEvents(missionId, plan, detail, startedAt, hasLive),
  ];

  const taskLabel = buildTaskLabel(planPhases);
  const phases = resolvePhases(planPhases, phaseOutputs, detail);
  derived.push(...derivePhaseEvents(missionId, phases, startedAt, hasLive, taskLabel));
  derived.push(...deriveTerminalEvents(missionId, detail, startedAt, hasLive));

  let events = mergeAndDedupeEvents(derived, live, detail);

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
  events = applyAwaitingReviewPatch(events, detail);
  return applyMissionError(events, detail?.error);
}
