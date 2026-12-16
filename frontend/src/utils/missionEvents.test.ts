import { describe, it, expect } from 'vitest';

import type { FeedEvent } from '../stores/feedStore';
import { normalize } from '../stores/feedStore';
import {
  buildMissionEvents,
  buildTranscript,
  CONVERSATION_EVENT_TYPES,
  friendlyMissionError,
  missionReviewMessage,
  TIMELINE_EVENT_TYPES,
} from './missionEvents';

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

describe('friendlyMissionError', () => {
  it('explains an Agent Runtime planning timeout without exposing the internal route', () => {
    expect(friendlyMissionError(
      'Agent Runtime API /missions/Oct30-2/agents/agent-Oct30-2-planner failed (500): Request timed out after 1860000ms',
    )).toBe('Mission agent request timed out after 31 minute(s). The planner did not finish generating a plan.');
  });
  describe('missionReviewMessage', () => {
    it('summarizes missing deliverables without dumping escaped task output', () => {
      const message = missionReviewMessage({ gaps: [
        'Task "Research" (task-1) has no execution result.',
        'Task "Recovery" (task-2) is incomplete. Reason: \\nDraft\\nContent',
        'Task "Recovery" (task-2) is missing expected artifact "brief.txt". No content.',
        'Task "Retry" (task-3) is missing expected artifact "brief.txt". No content.',
      ] });
      expect(message).toContain('the agents could not complete brief.txt');
      expect(message).not.toContain('\\n');
      expect(message).not.toContain('Draft');
      expect(message).not.toContain('task-2');
    });
  });

  it('explains when no eligible model provider is available', () => {
    expect(friendlyMissionError(
      'Agent Runtime API /missions/Oct30-2/agents/agent-Oct30-2-planner failed (500): MODEL_SELECTION_EXHAUSTED: Every eligible model was attempted or unavailable.',
    )).toBe('Planning stopped because no eligible LLM provider was available. Restore or configure an eligible provider, then retry.');
  });

  it('explains when model routing detects a repeated candidate', () => {
    expect(friendlyMissionError(
      'Agent Runtime API /missions/Oct30-2/agents/agent-Oct30-2-planner failed (500): Brain model routing made no progress after 2 retry requests.',
    )).toBe('Planning stopped because the Brain model router repeated a candidate without advancing. Check model-provider availability before retrying.');
  });
  it('never renders a structured tool manifest as an error message', () => {
    const manifest = JSON.stringify({
      id: 'content-performance-seo',
      name: 'Content Performance & SEO Insight',
      type: 'code',
      capabilities: [],
      inputs: { query: 'string' },
      inputSchema: { type: 'object', properties: {} },
      outputs: {},
    });
    const message = friendlyMissionError(manifest);
    expect(message).not.toContain('content-performance-seo');
    expect(message).not.toContain('inputSchema');
    expect(message).toBe('The Agent returned internal data instead of a readable result.');
  });

  it('removes an embedded JSON payload from a readable error', () => {
    const message = friendlyMissionError('The task could not finish. {"id":"leaked","inputSchema":{}} Retry with a different approach.');
    expect(message).toBe('The task could not finish. Retry with a different approach.');
  });
});
describe('buildMissionEvents', () => {
  it('does not repeat a mission milestone that the mission already recorded', () => {
    const liveEvents: FeedEvent[] = [
      feedEvent({ id: 'e1', type: 'mission_started', timestamp: 1 }),
      feedEvent({ id: 'e2', type: 'planner_started', timestamp: 2 }),
      feedEvent({ id: 'e3', type: 'mission_failed', timestamp: 3, metadata: { error: 'planner gave up' } }),
    ];

    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents,
      detail: {
        status: 'failed',
        error: 'planner gave up',
        startedAt: 1,
        completedAt: 3,
        input: { prompt: 'Create an Agent run business' },
      },
    });

    const lifecycle = events.filter((event) => String(event.type).startsWith('mission_'));
    expect(lifecycle.map((event) => event.type)).toEqual(['mission_started', 'mission_failed']);
  });

  it('keeps the derived milestone when the mission has not recorded one', () => {
    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents: [],
      detail: {
        status: 'failed',
        error: 'planner gave up',
        startedAt: 1,
        completedAt: 3,
        input: { prompt: 'Create an Agent run business' },
      },
    });

    const lifecycle = events.filter((event) => String(event.type).startsWith('mission_'));
    expect(lifecycle.map((event) => event.type)).toEqual(['mission_started', 'mission_failed']);
    expect(lifecycle[1]?.message).toContain('planner gave up');
  });

  it('explains a failure with the reason recorded on the mission', () => {
    const liveEvents: FeedEvent[] = [
      feedEvent({ id: 'e1', type: 'mission_started', timestamp: 1 }),
      feedEvent({ id: 'e2', type: 'mission_failed', timestamp: 3 }),
    ];

    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents,
      detail: {
        status: 'failed',
        error: 'Planner Agent request failed on attempt 88',
        startedAt: 1,
        completedAt: 3,
        input: { prompt: 'Create an Agent run business' },
      },
    });

    const failure = events.find((event) => event.type === 'mission_failed');
    expect(failure?.message).toBe('Mission failed: Planner Agent request failed on attempt 88');
  });

  it('lists a milestone that was announced twice only once', () => {
    const liveEvents: FeedEvent[] = [
      feedEvent({ id: 'e1', type: 'mission_started', timestamp: 1 }),
      feedEvent({ id: 'e2', type: 'planner_started', timestamp: 2 }),
      feedEvent({ id: 'e3', type: 'mission_started', timestamp: 3 }),
      feedEvent({ id: 'e4', type: 'mission_failed', timestamp: 4 }),
    ];

    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents,
      detail: { status: 'failed', error: 'planner gave up', startedAt: 1, completedAt: 4 },
    });

    expect(events.filter((event) => event.type === 'mission_started')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'mission_failed')).toHaveLength(1);
  });

  it('does not repeat a phase or task that the mission already recorded', () => {    const liveEvents: FeedEvent[] = [
      feedEvent({ id: 'e1', type: 'mission_started', timestamp: 1 }),
      feedEvent({ id: 'e2', type: 'phase_started', timestamp: 2, metadata: { phaseId: 'phase-1' } }),
      feedEvent({ id: 'e3', type: 'task_completed', timestamp: 3, metadata: { phaseId: 'phase-1', taskId: 'task-1' } }),
      feedEvent({ id: 'e4', type: 'phase_completed', timestamp: 4, metadata: { phaseId: 'phase-1' } }),
    ];

    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents,
      detail: { status: 'running', startedAt: 1 },
      plan: {
        summary: 'Ship it',
        phases: [{
          id: 'phase-1',
          name: 'Build',
          tasks: [{ id: 'task-1', title: 'Build the thing' }],
        }],
      },
      phaseOutputs: [{
        phaseId: 'phase-1',
        name: 'Build',
        status: 'completed',
        tasks: [{ taskId: 'task-1', status: 'completed' }],
      }],
    });

    expect(events.filter((event) => event.type === 'phase_started')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'task_completed')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'phase_completed')).toHaveLength(1);
  });

  it('shows planner, phase, task, and incomplete milestones in the timeline', () => {
    const liveEvents: FeedEvent[] = [
      feedEvent({ id: 'e1', type: 'mission_started', timestamp: 1 }),
      feedEvent({ id: 'e2', type: 'planner_started', timestamp: 2 }),
      feedEvent({ id: 'e3', type: 'plan_generated', timestamp: 3 }),
      feedEvent({ id: 'e4', type: 'phase_started', timestamp: 4, metadata: { phaseId: 'phase-1' } }),
      feedEvent({ id: 'e5', type: 'task_started', timestamp: 5, metadata: { phaseId: 'phase-1', taskId: 'task-1' } }),
      feedEvent({ id: 'e6', type: 'task_failed', timestamp: 6, metadata: { phaseId: 'phase-1', taskId: 'task-1' } }),
      feedEvent({ id: 'e7', type: 'mission_incomplete', timestamp: 7, metadata: { reason: 'The deliverable is missing.' } }),
    ];
    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents,
      detail: {
        status: 'incomplete',
        startedAt: 1,
        completedAt: 7,
        output: { outputs: { gaps: ['The deliverable is missing.'] } },
      },
    });

    const timeline = events.filter((event) => TIMELINE_EVENT_TYPES.has(String(event.type)));
    expect(timeline.map((event) => event.type)).toEqual([
      'mission_started',
      'planner_started',
      'plan_generated',
      'phase_started',
      'task_started',
      'task_failed',
      'mission_incomplete',
    ]);
  });

  it('derives an incomplete outcome and reason from persisted mission state', () => {
    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents: [],
      detail: {
        status: 'incomplete',
        startedAt: 1,
        completedAt: 3,
        output: { outputs: { gaps: ['A planned task did not complete.'] } },
      },
    });

    const incomplete = events.find((event) => event.type === 'mission_incomplete');
    expect(incomplete?.message).toBe('Mission not finished yet. Resume it to continue working through the remaining steps.');
  });

  it('replaces an incorrect completion event when the mission needs review', () => {
    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents: [feedEvent({ id: 'incorrect-completion', type: 'mission_completed', timestamp: 3 })],
      detail: {
        status: 'awaiting_review',
        startedAt: 1,
        completedAt: 3,
        output: { outputs: { gaps: ['The email was not sent.'] } },
      },
    });

    expect(events.some((event) => event.type === 'mission_completed')).toBe(false);
    expect(events.find((event) => event.type === 'mission_needs_review')?.message)
      .toContain('The email was not sent.');
  });

  it('posts the recorded review issue in the conversation for live and reloaded events', () => {
    const review = normalize({
      id: 'review', type: 'mission_needs_review', missionId: MISSION_ID, timestamp: 3,
      data: { reviewStatus: 'awaiting_review', reason: 'Recovery made no progress.', gaps: ['The email was not sent.'] },
    })!;
    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents: [review],
      detail: { status: 'awaiting_review', startedAt: 1, completedAt: 3 },
    });
    const transcript = buildTranscript(events.filter((event) => CONVERSATION_EVENT_TYPES.has(event.type)));
    const reviewLine = transcript.flatMap((turn) => turn.lines).find((line) => line.type === 'mission_needs_review');
    expect(reviewLine?.text).toContain('The email was not sent.');
    expect(reviewLine?.text).toContain('Recovery made no progress.');
    expect(reviewLine?.text).toContain('send guidance or select Resume');
  });

  it('explains legacy review events using current saved gaps', () => {
    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents: [feedEvent({ id: 'legacy', type: 'mission_needs_review', timestamp: 3 })],
      detail: { status: 'awaiting_review', output: { outputs: { gaps: ['The endpoint is not configured.'] } } },
    });
    expect(events.find((event) => event.type === 'mission_needs_review')?.message)
      .toContain('The endpoint is not configured.');
  });

  it('keeps a new review explanation after each resume', () => {
    const review = (id: string, timestamp: number, gap: string) => normalize({
      id, type: 'mission_needs_review', missionId: MISSION_ID, timestamp,
      data: { reviewStatus: 'awaiting_review', gaps: [gap] },
    })!;
    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents: [
        review('first', 2, 'The endpoint is not configured.'),
        feedEvent({ id: 'resume', type: 'mission_resumed', timestamp: 3 }),
        review('second', 4, 'The request was rejected.'),
      ],
      detail: { status: 'awaiting_review', startedAt: 1, completedAt: 4 },
    });
    const advice = events.filter((event) => event.type === 'mission_needs_review').map((event) => event.message);
    expect(advice).toHaveLength(2);
    expect(advice[0]).toContain('endpoint');
    expect(advice[1]).toContain('request was rejected');
  });

  it('keeps the review conversation after the mission completes', () => {
    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents: [
        normalize({ id: 'review', type: 'mission_needs_review', missionId: MISSION_ID, timestamp: 2,
          data: { gaps: ['The endpoint is not configured.'] } })!,
        feedEvent({ id: 'resume', type: 'mission_resumed', timestamp: 3 }),
        feedEvent({ id: 'complete', type: 'mission_completed', timestamp: 4 }),
      ],
      detail: { status: 'completed', startedAt: 1, completedAt: 4 },
    });
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(['mission_needs_review', 'mission_completed']));
  });

  it('explains an input request and warns before resuming an uncertain action', () => {
    expect(normalize({
      type: 'mission_needs_review', missionId: MISSION_ID,
      data: { reviewStatus: 'awaiting_user_input', taskTitle: 'Configure email' },
    })?.message).toContain('Answer the question to continue');
    expect(normalize({
      type: 'mission_needs_review', missionId: MISSION_ID,
      data: { reviewStatus: 'awaiting_review', gaps: ['The send outcome is uncertain.'] },
    })?.message).toContain('Verify the uncertain outcome before resuming');
  });

  it('lists a resolved user input once even when the resume re-emits it', () => {
    const resolved = feedEvent({
      id: 'resolved-1',
      type: 'user_input_resolved',
      timestamp: 5,
      message: 'smtp_host: smtp.example.com',
      metadata: { phaseId: 'phase-1', taskId: 'task-1', response: 'smtp_host: smtp.example.com' },
    });
    const liveEvents: FeedEvent[] = [
      feedEvent({ id: 'e1', type: 'mission_started', timestamp: 1 }),
      resolved,
      { ...resolved, id: 'resolved-2', timestamp: 6 },
      { ...resolved, id: 'resolved-3', timestamp: 7, message: 'duplicate' },
    ];

    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents,
      detail: { status: 'running', startedAt: 1 },
    });

    expect(events.filter((event) => event.type === 'user_input_resolved')).toHaveLength(1);
  });
});
