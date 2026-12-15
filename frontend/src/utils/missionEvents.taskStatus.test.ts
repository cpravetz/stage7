import { describe, it, expect } from 'vitest';
import type { FeedEvent } from '../stores/feedStore';
import { buildMissionEvents } from './missionEvents';
import { derivePhaseStatus, getTaskStatus } from '../pages/MissionRoom';

const MISSION_ID = 'mission-1792463149262';

function feedEvent(partial: Partial<FeedEvent> & { id: string; type: string }): FeedEvent {
  return {
    source: 'orchestrator',
    message: partial.type,
    timestamp: 1_700_000_000_000,
    missionId: MISSION_ID,
    ...partial,
  };
}

describe('task status', () => {
  const task = { id: 'task-1', title: 'Do the thing' } as { id: string; title: string };
  const phaseId = 'phase-1';

  it('marks a task in progress when task_started is the latest event', () => {
    const events: FeedEvent[] = [
      feedEvent({ id: 'e1', type: 'task_started', timestamp: 1, metadata: { phaseId, taskId: 'task-1' } }),
    ];
    expect(getTaskStatus(task as any, phaseId, [], events)).toBe('in_progress');
  });

  it('marks a task completed when task_completed is the latest event', () => {
    const events: FeedEvent[] = [
      feedEvent({ id: 'e1', type: 'task_started', timestamp: 1, metadata: { phaseId, taskId: 'task-1' } }),
      feedEvent({ id: 'e2', type: 'task_completed', timestamp: 2, metadata: { phaseId, taskId: 'task-1' } }),
    ];
    expect(getTaskStatus(task as any, phaseId, [], events)).toBe('completed');
  });

  it('marks an uncompleted task incomplete rather than failed or completed', () => {
    const events: FeedEvent[] = [
      feedEvent({ id: 'e1', type: 'task_started', timestamp: 1, metadata: { phaseId, taskId: 'task-1' } }),
      feedEvent({ id: 'e2', type: 'task_incomplete', timestamp: 2, metadata: { phaseId, taskId: 'task-1' } }),
    ];
    expect(getTaskStatus(task as any, phaseId, [], events)).toBe('incomplete');
    const displayed = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents: events,
      detail: { status: 'awaiting_review', startedAt: 1, completedAt: 3 },
    });
    expect(displayed.some((event) => event.type === 'task_incomplete')).toBe(true);
    expect(displayed.some((event) => event.type === 'task_completed' || event.type === 'task_failed')).toBe(false);
  });

  it('marks a task running when the mission is running and the plan task is in_progress', () => {
    const events: FeedEvent[] = [];
    const planTask = { ...task, status: 'in_progress' } as any;
    expect(getTaskStatus(planTask, phaseId, [], events, 'running')).toBe('in_progress');
  });

  it('marks a task pending when the mission is running but the task never started', () => {
    const events: FeedEvent[] = [];
    const planTask = { ...task, status: 'pending' } as any;
    expect(getTaskStatus(planTask, phaseId, [], events, 'running')).toBe('pending');
  });

  it('derives a phase running when any task is running', () => {
    const phase = { id: 'phase-1', name: 'Build', tasks: [task] } as any;
    const events: FeedEvent[] = [
      feedEvent({ id: 'e1', type: 'task_started', timestamp: 1, metadata: { phaseId, taskId: 'task-1' } }),
    ];
    expect(derivePhaseStatus(phase, [], events, 'running')).toBe('running');
  });
});
