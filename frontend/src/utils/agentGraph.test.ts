import { describe, expect, it } from 'vitest';
import type { FeedEvent } from '../stores/feedStore';
import {
  buildAgentGraph,
  deriveGraphEdges,
  deriveGraphNodes,
  layeredLayout,
  nodeStatusColor,
} from './agentGraph';

const MISSION = 'm1';

function event(id: string, type: string, timestamp: number, metadata: Record<string, unknown> = {}): FeedEvent {
  return { id, type, source: 'orchestrator', message: type, timestamp, missionId: MISSION, metadata };
}

function agent(id: string, role: string, status?: string) {
  return { id: `agent-${MISSION}-${id}`, name: role, role, status };
}

describe('deriveGraphNodes', () => {
  it('labels oversight roles and keeps the panel identity scheme', () => {
    const nodes = deriveGraphNodes([
      agent('mission-director', 'mission-director', 'running'),
      agent('researcher', 'researcher', 'completed'),
    ]);
    expect(nodes.map((n) => n.id)).toEqual([
      `agent-${MISSION}-mission-director`,
      `agent-${MISSION}-researcher`,
    ]);
    expect(nodes[0].label).toBe('Director');
    expect(nodes[0].kind).toBe('agent');
  });
});

describe('deriveGraphEdges', () => {
  it('derives solid task edges from task events via metadata.agentRole', () => {
    const edges = deriveGraphEdges([
      event('t1', 'task_started', 1, { agentRole: 'researcher' }),
      event('t2', 'task_completed', 2, { agentRole: 'writer' }),
    ], undefined, MISSION);
    expect(edges).toHaveLength(2);
    expect(edges[0]).toMatchObject({
      from: `agent-${MISSION}-mission-director`,
      to: `agent-${MISSION}-researcher`,
      kind: 'task',
      count: 1,
    });
  });

  it('dedupes by (from, to, kind) and accumulates a count', () => {
    const edges = deriveGraphEdges([
      event('t1', 'task_started', 1, { agentRole: 'researcher' }),
      event('t2', 'task_completed', 2, { agentRole: 'researcher' }),
      event('t3', 'task_failed', 3, { agentRole: 'Researcher' }),
    ], undefined, MISSION);
    expect(edges).toHaveLength(1);
    expect(edges[0].count).toBe(3);
    expect(edges[0].id).toBe(`agent-${MISSION}-mission-director->agent-${MISSION}-researcher#task`);
  });

  it('derives one thin conversation edge from operator/director dialogue types', () => {
    const edges = deriveGraphEdges([
      event('u1', 'user', 1),
      event('a1', 'agent_acknowledgement', 2, { agentRole: 'mission-director' }),
      event('q1', 'question_asked', 3),
    ], undefined, MISSION);
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      from: `agent-${MISSION}-mission-director`,
      to: `agent-${MISSION}-operator`,
      kind: 'conversation',
      count: 3,
    });
  });

  it('ignores events from other missions', () => {
    const edges = deriveGraphEdges([
      { ...event('t1', 'task_started', 1, { agentRole: 'researcher' }), missionId: 'other' },
    ], undefined, MISSION);
    expect(edges).toHaveLength(0);
  });

  it('derives dashed plan-dependency edges between distinct owner roles', () => {
    const plan = {
      phases: [{
        id: 'phase-1',
        tasks: [
          { id: 'task-1', agentRole: 'researcher' },
          { id: 'task-2', agentRole: 'writer', dependsOnTaskIds: ['task-1'] },
        ],
      }],
    };
    const edges = deriveGraphEdges([], plan, MISSION);
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      from: `agent-${MISSION}-researcher`,
      to: `agent-${MISSION}-writer`,
      kind: 'plan-dependency',
      count: 1,
    });
  });

  it('draws no edge for a same-role dependency', () => {
    const plan = {
      phases: [{
        id: 'phase-1',
        tasks: [
          { id: 'task-1', agentRole: 'writer' },
          { id: 'task-2', agentRole: 'Writer', dependsOnTaskIds: ['task-1'] },
        ],
      }],
    };
    expect(deriveGraphEdges([], plan, MISSION)).toHaveLength(0);
  });

  it('skips a dependency whose owner role cannot be resolved', () => {
    const plan = {
      phases: [{
        id: 'phase-1',
        tasks: [
          { id: 'task-1' },
          { id: 'task-2', agentRole: 'writer', dependsOnTaskIds: ['task-1', 'task-missing'] },
        ],
      }],
    };
    expect(deriveGraphEdges([], plan, MISSION)).toHaveLength(0);
  });
});

describe('layeredLayout', () => {
  it('is deterministic: same input, identical coordinates', () => {
    const nodes = deriveGraphNodes([
      agent('mission-director', 'mission-director'),
      agent('planner', 'planner'),
      agent('researcher', 'researcher'),
    ]);
    const first = layeredLayout(nodes, []);
    const second = layeredLayout([...nodes].reverse(), []);
    expect(first.get(`agent-${MISSION}-researcher`)).toEqual(second.get(`agent-${MISSION}-researcher`));
  });

  it('puts the operator on top, oversight hubs in layer 1, agents below', () => {
    const nodes = [
      ...deriveGraphNodes([
        agent('mission-director', 'mission-director'),
        agent('researcher', 'researcher'),
      ]),
      { id: `agent-${MISSION}-operator`, label: 'Operator', kind: 'operator' as const },
    ];
    const layout = layeredLayout(nodes, []);
    expect(layout.get(`agent-${MISSION}-operator`)?.layer).toBe(0);
    expect(layout.get(`agent-${MISSION}-mission-director`)?.layer).toBe(1);
    expect(layout.get(`agent-${MISSION}-researcher`)?.layer).toBe(2);
    expect(layout.get(`agent-${MISSION}-researcher`)?.y)
      .toBeGreaterThan(layout.get(`agent-${MISSION}-mission-director`)?.y ?? 0);
  });

  it('centers a single node in its layer', () => {
    const layout = layeredLayout([{ id: 'solo', label: 'Solo', kind: 'agent' }], []);
    expect(layout.get('solo')?.x).toBe(300);
  });
});

describe('buildAgentGraph', () => {
  it('adds the operator node only when conversation was observed', () => {
    const agents = [agent('mission-director', 'mission-director', 'running')];
    const withConversation = buildAgentGraph(
      agents,
      [event('u1', 'user', 1)],
      undefined,
      MISSION,
    );
    expect(withConversation.nodes.map((n) => n.id)).toContain(`agent-${MISSION}-operator`);
    expect(withConversation.edges).toHaveLength(1);

    const withoutConversation = buildAgentGraph(
      agents,
      [event('t1', 'task_started', 1, { agentRole: 'researcher' })],
      undefined,
      MISSION,
    );
    expect(withoutConversation.nodes.map((n) => n.id)).not.toContain(`agent-${MISSION}-operator`);
    // The task edge points at a role with no node and is dropped.
    expect(withoutConversation.edges).toHaveLength(0);
  });

  it('never keeps an edge pointing at a missing node', () => {
    const model = buildAgentGraph(
      [agent('researcher', 'researcher')],
      [event('t1', 'task_started', 1, { agentRole: 'researcher' })],
      undefined,
      MISSION,
    );
    const ids = new Set(model.nodes.map((n) => n.id));
    for (const edge of model.edges) {
      expect(ids.has(edge.from)).toBe(true);
      expect(ids.has(edge.to)).toBe(true);
    }
  });
});

describe('nodeStatusColor', () => {
  it('covers the badge vocabulary including statuses with no badge class', () => {
    expect(nodeStatusColor('running')).toBe('#22c55e');
    expect(nodeStatusColor('completed')).toBe('#38bdf8');
    expect(nodeStatusColor('failed')).toBe('#ef4444');
    expect(nodeStatusColor('planning')).toBe('#f59e0b');
    expect(nodeStatusColor('waiting')).toBe('#f59e0b');
    expect(nodeStatusColor('planned')).toBe('#94a3b8');
    expect(nodeStatusColor('incomplete')).toBe('#a78bfa');
    expect(nodeStatusColor(undefined)).toBe('#94a3b8');
    expect(nodeStatusColor('mystery')).toBe('#94a3b8');
  });
});
