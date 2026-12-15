import { describe, it, expect } from 'vitest';
import type { FeedEvent } from '../stores/feedStore';
import { normalize } from '../stores/feedStore';
import {
  buildMissionEvents,
  buildTranscript,
  CONVERSATION_EVENT_TYPES,
  summarizeModelUsage,
  summarizeMissionExecution,
  missionGapText,
  userFacingTaskTitle,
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

describe('mission conversation', () => {
  it('attributes task output to the named Agent and preserves multiline content', () => {
    const taskEvent = feedEvent({
      id: 'named-agent-output',
      type: 'task_completed',
      message: 'Task completed: Send message',
      metadata: {
        taskTitle: 'Send message',
        agentId: 'agent-mission-sms-specialist',
        agentName: 'SMS Specialist Agent',
        agentRole: 'sms-specialist',
        output: 'To: 347-882-8389\nMessage: Watson, come here.',
      },
    });

    const transcript = buildTranscript([taskEvent]);

    expect(transcript[0]?.label).toBe('SMS Specialist Agent');
    expect(transcript[0]?.lines.at(-1)?.text).toBe('To: 347-882-8389\nMessage: Watson, come here.');
  });

  it('explains plan amendments and attributes review updates to the reviewer Agent', () => {
    const amended = normalize({
      type: 'phase_plan_amended',
      missionId: MISSION_ID,
      timestamp: 3,
      data: {
        phaseId: 'phase-1',
        gaps: ['SMTP configuration is missing'],
        task: { title: 'Collect email service configuration' },
        agentId: 'agent-mission-phase-reviewer',
        agentName: 'Phase Reviewer Agent',
        agentRole: 'phase-reviewer',
      },
    });

    expect(amended?.message).toContain('Review noted: SMTP configuration is missing.');
    expect(amended?.message).toContain('Follow-up task added: Collect email service configuration.');
    expect(buildTranscript([amended!])[0]?.label).toBe('Phase Reviewer Agent');
  });

  it('shows completed task output as text and preserves plan amendment gaps', () => {
    const completedTask = feedEvent({
      id: 'task-output',
      type: 'task_completed',
      message: 'Task completed: Draft message',
      timestamp: 2,
      metadata: {
        phaseId: 'phase-1',
        taskId: 'task-1',
        taskTitle: 'Draft message',
        output: 'Subject: Welcome\nBody: Your account is ready.',
      },
    });
    const transcript = buildTranscript([completedTask]);
    expect(transcript[0]?.lines).toContainEqual({
      kind: 'text',
      type: 'task_output',
      text: 'Subject: Welcome\nBody: Your account is ready.',
    });

    const amended = normalize({
      type: 'phase_plan_amended',
      missionId: MISSION_ID,
      timestamp: 3,
      data: { phaseId: 'phase-1', gaps: ['Delivery API unavailable'] },
    });
    expect(amended?.message).toContain('Delivery API unavailable');
  });

  it('never renders structured JSON dumps in the mission conversation', () => {
    const manifest = JSON.stringify({
      id: 'content-performance-seo',
      name: 'Content Performance & SEO Insight',
      type: 'code',
      capabilities: [],
      inputs: { query: 'string' },
      inputSchema: { type: 'object', properties: {} },
      outputs: {},
    });
    const taskEvent = feedEvent({
      id: 'json-task-output',
      type: 'task_completed',
      message: `Task completed: Research\n${manifest}`,
      metadata: { taskTitle: 'Research', output: manifest },
    });
    const toolEvent = feedEvent({
      id: 'json-tool-output',
      type: 'tool',
      message: `✅${manifest}`,
    });

    const transcript = buildTranscript([taskEvent, toolEvent]);
    const rendered = transcript.flatMap((turn) => turn.lines.map((line) => line.text)).join('\n');
    expect(rendered).not.toContain('content-performance-seo');
    expect(rendered).not.toContain('inputSchema');
    expect(rendered).not.toContain('"id"');
  });

  it('renders JSON-wrapped input requests as plain questions in the conversation', () => {
    const transcript = buildTranscript([
      feedEvent({
        id: 'question-asked',
        type: 'question_asked',
        message: 'Agent needs your input',
        metadata: {
          question: '__ASK_USER__:{"question":"Which account should I use?","format":"text"}',
        },
      }),
    ]);

    expect(transcript[0]?.lines[0]?.text).toBe('Which account should I use?');
    expect(JSON.stringify(transcript)).not.toContain('__ASK_USER__');
    expect(JSON.stringify(transcript)).not.toContain('"format"');

    const embeddedQuestion = buildTranscript([
      feedEvent({
        id: 'embedded-question',
        type: 'question_asked',
        message: 'Agent needs your input: {"question":"Which region should I target?"}',
      }),
    ]);
    expect(embeddedQuestion[0]?.lines[0]?.text).toBe('Which region should I target?');
  });

  it('keeps internal JSON receipts and validation jargon out of the conversation', () => {
    const taskEvent = feedEvent({
      id: 'internal-output',
      type: 'task_completed',
      message: 'Task output is incomplete: Agent response validation failed after one correction.',
      metadata: {
        agentName: 'Messaging Agent',
        output: 'The service could not be found.\n[{"toolId":"__list_tools","outcome":"success","content":"..."}]',
      },
    });
    const transcript = buildTranscript([taskEvent]);

    expect(transcript[0]?.lines[0]?.text).toBe(
      'I could not verify this step yet, so I am checking another approved way to finish it.',
    );
    expect(transcript[0]?.lines[1]?.text).toBe('The service could not be found.');
    expect(JSON.stringify(transcript)).not.toContain('__list_tools');
    expect(JSON.stringify(transcript)).not.toContain('validation failed');
  });

  it('strips escaped internal receipt JSON and keeps posts in chronological order', () => {
    const transcript = buildTranscript([
      feedEvent({
        id: 'later-post',
        type: 'task_completed',
        timestamp: 30,
        metadata: { agentName: 'Email Agent', output: 'Email could not be sent.' },
      }),
      feedEvent({
        id: 'earlier-post',
        type: 'task_completed',
        timestamp: 10,
        metadata: {
          agentName: 'Text Agent',
          output: 'The service could not be found.\n[{\\"toolId\\":\\"__list_tools\\",\\"outcome\\":\\"success\\"}]',
        },
      }),
      feedEvent({
        id: 'interleaved-post',
        type: 'task_completed',
        timestamp: 20,
        metadata: { agentName: 'Email Agent', output: 'Checking the mail service.' },
      }),
    ]);

    expect(transcript.map((turn) => turn.label)).toEqual(['Text Agent', 'Email Agent', 'Email Agent']);
    expect(transcript.map((turn) => turn.timestamp)).toEqual([10, 20, 30]);
    expect(transcript[0]?.lines.at(-1)?.text).toBe('The service could not be found.');
    expect(JSON.stringify(transcript)).not.toContain('__list_tools');
  });

  it('summarizes internal tool protocol messages in plain language', () => {
    const transcript = buildTranscript([
      feedEvent({
        id: 'tool-search',
        type: 'tool',
        message: '{"tool":"__list_tools","args":{"query":"send SMS"}}',
      }),
      feedEvent({
        id: 'agent-reasoning',
        type: 'monologue',
        message: 'We need to review whether a verified external-operation receipt exists: {"toolId":"__list_tools"}.',
      }),
    ]);

    expect(transcript[0]?.lines[0]?.text).toBe('Checking which services are available.');
    expect(transcript[1]?.lines[0]?.text).toBe('I am checking the results before continuing.');
    expect(JSON.stringify(transcript)).not.toContain('__list_tools');
  });

  it('never publishes raw tool manifests as conversation output', () => {
    const manifest = JSON.stringify({
      id: 'sms_sender',
      name: 'SMS Sender',
      type: 'code',
      language: 'javascript',
      entrypoint: 'index.js',
      sourceCode: 'const input = __tool_input;',
    });
    const transcript = buildTranscript([
      feedEvent({
        id: 'json-output',
        type: 'task_completed',
        message: 'Task completed: Send exact message payload',
        metadata: {
          agentName: 'Action Agent',
          phaseId: 'phase-1',
          taskId: 'task-1',
          output: manifest,
        },
      }),
    ]);

    expect(transcript[0]?.lines).toHaveLength(1);
    expect(JSON.stringify(transcript)).not.toContain('sms_sender');
    expect(JSON.stringify(transcript)).not.toContain('sourceCode');
  });

  it('keeps agent-to-agent reasoning out of the conversation', () => {
    const transcript = buildTranscript([
      feedEvent({
        id: 'internal-blocker',
        type: 'task_incomplete',
        message: 'Task incomplete: Send exact message payload — Task "Send exact message payload" (phase-1-task-1) did not complete a verified action outside the system. Steps that ran: __list_tools, __create_tool, email_sender.',
        metadata: {
          agentName: 'Action Agent',
          phaseId: 'phase-1',
          taskId: 'task-1',
          output: "Tool 'sms_sender' already failed and generic capability resolution was already attempted. Original failure: not in the live system catalog. bounded repair failed: execution failed. The phase reviewer should use this blocker to regroup the task.",
        },
      }),
    ]);

    const serialized = JSON.stringify(transcript);
    expect(serialized).not.toContain('Steps that ran');
    expect(serialized).not.toContain('phase reviewer');
    expect(serialized).not.toContain('__list_tools');
    expect(serialized).not.toContain('bounded repair');
    expect(transcript[0]?.lines[0]?.text).toBe(
      'Task incomplete: Send exact message payload — I could not verify this step yet, so I am checking another approved way to finish it.',
    );
  });

  it('does not render agent reasoning or raw JSON agent replies', () => {
    const transcript = buildTranscript([
      feedEvent({
        id: 'agent-json',
        type: 'agent_response',
        message: '{"id":"sms_sender","name":"SMS Sender","type":"code"}',
        metadata: { agentName: 'Mission Director', agentRole: 'mission-director' },
      }),
      feedEvent({
        id: 'agent-thought',
        type: 'agent_acknowledgement',
        message: 'Message received.',
        metadata: {
          agentName: 'Mission Director',
          agentRole: 'mission-director',
          thought: 'A user message arrived during the mission. I need to decide whether to forward it.',
        },
      }),
    ]);

    expect(JSON.stringify(transcript)).not.toContain('sms_sender');
    expect(JSON.stringify(transcript)).not.toContain('A user message arrived');
    expect(CONVERSATION_EVENT_TYPES.has('monologue')).toBe(false);
  });

  it('tells the user what happened to a mission that failed while planning', () => {
    const liveEvents: FeedEvent[] = [
      feedEvent({ id: 'e1', type: 'mission_started', timestamp: 1, message: 'Mission started' }),
      feedEvent({ id: 'e2', type: 'planner_started', timestamp: 2, message: 'Planning mission' }),
      feedEvent({ id: 'e3', type: 'mission_failed', timestamp: 3 }),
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

    const conversation = events.filter((event) => CONVERSATION_EVENT_TYPES.has(String(event.type)));
    expect(conversation.map((event) => event.type)).toEqual([
      'user',
      'mission_started',
      'planner_started',
      'mission_failed',
    ]);

    const timeline = events.filter((event) => TIMELINE_EVENT_TYPES.has(String(event.type)));
    expect(timeline.map((event) => event.type)).toEqual(['mission_started', 'planner_started', 'mission_failed']);
  });

  it('keeps the planner updates short when the planner retries a lot', () => {
    const liveEvents: FeedEvent[] = [
      feedEvent({ id: 'e1', type: 'planner_started', timestamp: 1, message: 'Planning mission' }),
      ...Array.from({ length: 18 }, (_, index) => feedEvent({
        id: `p${index}`,
        type: 'planner_progress',
        timestamp: index + 2,
        message: `Planning update (attempt ${index + 1})`,
      })),
    ];

    const turns = buildTranscript(liveEvents);
    const progressLines = turns.flatMap((turn) =>
      turn.lines.filter((line) => line.type === 'planner_progress'),
    );

    expect(progressLines).toHaveLength(13);
    expect(progressLines[0]?.text).toContain('6 earlier planning updates');
  });

  it('reports the model usage of a mission instead of listing every call', () => {
    const liveEvents: FeedEvent[] = [
      feedEvent({ id: 'c1', type: 'cost_estimate', timestamp: 1, metadata: { tokensUsed: 100, estimatedCost: 0.01 } }),
      feedEvent({ id: 'c2', type: 'cost_estimate', timestamp: 2, metadata: { tokensUsed: 250, estimatedCost: 0.02 } }),
    ];

    expect(summarizeModelUsage(liveEvents)).toEqual({ calls: 2, tokens: 350, estimatedCost: 0.03 });
  });

  it('aggregates task run health metrics from mission events', () => {
    const liveEvents: FeedEvent[] = [
      feedEvent({
        id: 'e1',
        type: 'task_completed',
        timestamp: 1,
        metadata: {
          runMetrics: {
            wallMs: 4_000,
            brainCalls: 3,
            toolCalls: 2,
            delegations: 1,
            retries: 1,
            pauses: 0,
            stalledTurns: 1,
            uncertainEffects: 0,
          },
        },
      }),
      feedEvent({
        id: 'e2',
        type: 'task_incomplete',
        timestamp: 2,
        metadata: {
          runMetrics: {
            wallMs: 2_000,
            brainCalls: 2,
            toolCalls: 1,
            delegations: 0,
            retries: 0,
            pauses: 1,
            stalledTurns: 0,
            uncertainEffects: 1,
          },
        },
      }),
    ];

    expect(summarizeMissionExecution(liveEvents)).toEqual({
      wallMs: 6_000,
      brainCalls: 5,
      toolCalls: 3,
      delegations: 1,
      retries: 1,
      pauses: 1,
      stalledTurns: 1,
      uncertainEffects: 1,
    });
  });

  it('keeps machine task IDs out of human-facing mission text', () => {
    expect(userFacingTaskTitle(
      'Resolve mission completion gaps (attempt 2)',
      'phase-2-mission-recovery-2',
    )).not.toContain('phase-2');
    expect(userFacingTaskTitle(
      'Biz112902:phase-2-amendment-1:attempt-1:output',
      'phase-2-amendment-1',
    )).toBe('Complete the remaining mission requirement');
    expect(missionGapText([
      'Task "Resolve mission completion gaps (attempt 1)" (phase-2-mission-recovery-1) is incomplete, not completed.',
    ])).not.toContain('phase-2');
  });

  it('does not announce resume, planning, and plan generated after a user reply', () => {
    const plan = { phases: [{ id: 'phase-1', tasks: [{ id: 'task-1' }] }] };
    const liveEvents: FeedEvent[] = [
      feedEvent({ id: 'e1', type: 'mission_started', timestamp: 1 }),
      feedEvent({ id: 'e2', type: 'planner_started', timestamp: 2, message: 'Planning: ship it' }),
      normalize({
        id: 'e3', type: 'plan_generated', missionId: MISSION_ID, timestamp: 3,
        data: { plan, agentRole: 'planner' },
      })!,
      normalize({
        id: 'answer', type: 'user_input_resolved', missionId: MISSION_ID, timestamp: 4,
        data: { phaseId: 'phase-1', taskId: 'task-1', response: 'smtp.example.com' },
      })!,
      feedEvent({ id: 'e4', type: 'mission_resumed', timestamp: 5, message: 'Mission resumed' }),
      normalize({
        id: 'e5', type: 'plan_generated', missionId: MISSION_ID, timestamp: 6,
        data: { source: 'loaded', plan: { phases: [{ id: 'phase-1', tasks: [] }] } },
      })!,
      feedEvent({ id: 'e6', type: 'task_started', timestamp: 7, metadata: { phaseId: 'phase-1', taskId: 'task-1' } }),
    ];
    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents,
      detail: { status: 'running', startedAt: 1 },
    });

    const conversation = events.filter((event) => CONVERSATION_EVENT_TYPES.has(String(event.type)));
    expect(conversation.map((event) => event.type)).toEqual([
      'mission_started',
      'planner_started',
      'plan_generated',
      'user_input_resolved',
      'task_started',
    ]);
    expect(events.some((event) => event.type === 'plan_generated' && event.metadata?.plan)).toBe(true);

    const transcript = buildTranscript(conversation);
    expect(transcript.flatMap((turn) => turn.lines).map((line) => line.type)).toEqual([
      'mission_started',
      'planner_started',
      'plan_generated',
      'user_input_resolved',
      'task_started',
    ]);
    expect(transcript.at(-1)?.lines[0]?.type).toBe('task_started');
  });

  it('renders each resolved user reply once across resume and recovery', () => {
    const resolved = feedEvent({
      id: 'resolved-1',
      type: 'user_input_resolved',
      timestamp: 5,
      metadata: { phaseId: 'phase-1', taskId: 'task-1', response: 'smtp_host: smtp.example.com' },
    });
    const events = buildMissionEvents({
      missionId: MISSION_ID,
      liveEvents: [
        feedEvent({ id: 'e1', type: 'mission_resumed', timestamp: 4 }),
        resolved,
        { ...resolved, id: 'resolved-2', timestamp: 5 },
        { ...resolved, id: 'resolved-3', timestamp: 6 },
      ],
      detail: { status: 'running', startedAt: 1 },
    });
    const transcript = buildTranscript(events);

    expect(transcript.some((turn) => turn.lines.some((line) => line.type === 'mission_resumed'))).toBe(false);
    const userTurns = transcript.filter((turn) => turn.role === 'user');
    expect(userTurns).toHaveLength(1);
    expect(userTurns[0]?.lines[0]?.text).toBe('smtp_host: smtp.example.com');
  });
});
