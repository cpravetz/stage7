import type { FeedEvent } from '../stores/feedStore';
import { canonicalAgentRoleKey, missionAgentRoleLabel } from './missionEvents';

/**
 * Pure derivation of the agent network graph (OD-17): nodes from the panel's
 * agent state, edges from feed events and the mission plan. No network, no
 * React — every function here is deterministic and unit-testable.
 *
 * Edge model (user-approved): solid edges mean "observed in the feed" (task
 * dispatch, operator/director conversation); dashed edges mean "declared in
 * the plan" (artifact dependencies from dependsOnTaskIds). No agent→agent
 * observed edge is ever drawn because no event records one.
 */

export interface GraphAgent {
  id: string;
  name?: string;
  role?: string;
  status?: string;
}

export interface GraphNode {
  id: string;
  label: string;
  role?: string;
  status?: string;
  kind: 'agent' | 'operator';
}

export interface GraphEdge {
  /** Stable id: `${from}->${to}#${kind}` */
  id: string;
  from: string;
  to: string;
  kind: 'task' | 'conversation' | 'plan-dependency';
  /** How many observations back this edge (deduped by from/to/kind). */
  count: number;
}

export interface GraphPlanTask {
  id: string;
  agentRole?: string;
  dependsOnTaskIds?: string[];
}

export interface GraphPlanPhase {
  id: string;
  tasks: GraphPlanTask[];
}

export interface GraphPlan {
  phases: GraphPlanPhase[];
}

export interface GraphLayoutPoint {
  x: number;
  y: number;
  layer: number;
}

export interface GraphModel {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export const GRAPH_SVG_WIDTH = 600;
export const GRAPH_TOP_PAD = 44;
export const GRAPH_LAYER_HEIGHT = 84;

const TASK_EDGE_TYPES = new Set(['task_started', 'task_completed', 'task_incomplete', 'task_failed']);
const CONVERSATION_EDGE_TYPES = new Set([
  'user',
  'assistant',
  'agent_acknowledgement',
  'agent_response',
  'question_asked',
  'user_input_resolved',
]);

const OVERSIGHT_ROLE_LABELS: Record<string, string> = {
  'mission-director': 'Director',
  director: 'Director',
  planner: 'Planner',
  'phase-reviewer': 'Reviewer',
  'phase-review': 'Reviewer',
  'mission-evaluator': 'Evaluator',
};

// Badge hex tokens from index.css so node and status badge always agree.
// planned/waiting/planning have no badge class; the graph defines them here.
const STATUS_NODE_COLORS: Record<string, string> = {
  running: '#22c55e',
  completed: '#38bdf8',
  failed: '#ef4444',
  pending: '#f59e0b',
  waiting: '#f59e0b',
  planning: '#f59e0b',
  idle: '#94a3b8',
  planned: '#94a3b8',
  incomplete: '#a78bfa',
};

export function nodeStatusColor(status?: string): string {
  return (status && STATUS_NODE_COLORS[status]) || '#94a3b8';
}

export function canonicalGraphRole(role: string): string {
  return canonicalAgentRoleKey(role) || 'agent';
}

export function operatorNodeId(missionId: string): string {
  return `agent-${missionId}-operator`;
}

export function directorNodeId(missionId: string): string {
  return `agent-${missionId}-mission-director`;
}

function operatorNode(missionId: string): GraphNode {
  return { id: operatorNodeId(missionId), label: 'Operator', kind: 'operator' };
}

export function agentNodeLabel(agent: GraphAgent): string {
  const role = String(agent.role || '');
  const oversight = OVERSIGHT_ROLE_LABELS[canonicalGraphRole(role)];
  if (oversight) return oversight;
  if (agent.name && agent.name.trim()) return agent.name.trim();
  if (role.trim()) return missionAgentRoleLabel(role);
  return 'Agent';
}

export function deriveGraphNodes(agents: GraphAgent[]): GraphNode[] {
  return agents.map((agent) => ({
    id: agent.id,
    label: agentNodeLabel(agent),
    role: agent.role ? canonicalGraphRole(agent.role) : undefined,
    status: agent.status,
    kind: 'agent' as const,
  }));
}

export function deriveGraphEdges(
  events: FeedEvent[],
  plan: GraphPlan | null | undefined,
  missionId: string,
): GraphEdge[] {
  const edges = new Map<string, GraphEdge>();
  const director = directorNodeId(missionId);
  const operator = operatorNodeId(missionId);

  const bump = (from: string, to: string, kind: GraphEdge['kind']): void => {
    if (from === to) return;
    const id = `${from}->${to}#${kind}`;
    const existing = edges.get(id);
    if (existing) existing.count += 1;
    else edges.set(id, { id, from, to, kind, count: 1 });
  };

  for (const event of events) {
    if (event.missionId !== missionId) continue;
    const type = String(event.type);
    if (TASK_EDGE_TYPES.has(type)) {
      const role = typeof event.metadata?.agentRole === 'string' ? event.metadata.agentRole.trim() : '';
      if (role) bump(director, `agent-${missionId}-${canonicalGraphRole(role)}`, 'task');
    } else if (CONVERSATION_EDGE_TYPES.has(type)) {
      bump(director, operator, 'conversation');
    }
  }

  const taskRoleById = new Map<string, string>();
  for (const phase of plan?.phases || []) {
    for (const task of phase.tasks || []) {
      if (task.id && typeof task.agentRole === 'string' && task.agentRole.trim()) {
        taskRoleById.set(task.id, task.agentRole.trim());
      }
    }
  }
  for (const phase of plan?.phases || []) {
    for (const task of phase.tasks || []) {
      const role = typeof task.agentRole === 'string' ? task.agentRole.trim() : '';
      if (!role) continue;
      const dependentRole = canonicalGraphRole(role);
      for (const dependencyId of task.dependsOnTaskIds || []) {
        const dependencyRole = taskRoleById.get(dependencyId);
        // A dependency with no resolvable owner role is skipped, not invented.
        if (!dependencyRole) continue;
        const dependencyCanonical = canonicalGraphRole(dependencyRole);
        // Same-owner dependencies live in the node, not between nodes.
        if (dependencyCanonical === dependentRole) continue;
        bump(`agent-${missionId}-${dependencyCanonical}`, `agent-${missionId}-${dependentRole}`, 'plan-dependency');
      }
    }
  }

  return Array.from(edges.values());
}

/**
 * Layered layout: operator on top, oversight hubs next, remaining agents
 * below. Within a layer, order follows the input array (callers pass agents
 * in first-seen then plan-phase order). Deterministic: same input produces
 * identical coordinates.
 */
export function layeredLayout(nodes: GraphNode[], edges: GraphEdge[]): Map<string, GraphLayoutPoint> {
  // Edges are part of the locked signature; layer assignment needs no
  // crossing reduction at the <20-node scale this graph targets.
  void edges;
  const layers: GraphNode[][] = [[], [], []];
  for (const node of nodes) {
    const layer = node.kind === 'operator'
      ? 0
      : (node.role && OVERSIGHT_ROLE_LABELS[node.role]) ? 1 : 2;
    layers[layer].push(node);
  }

  const positions = new Map<string, GraphLayoutPoint>();
  const padding = 70;
  layers.forEach((layerNodes, layer) => {
    const count = layerNodes.length;
    layerNodes.forEach((node, index) => {
      const x = count === 1
        ? GRAPH_SVG_WIDTH / 2
        : padding + (index * (GRAPH_SVG_WIDTH - 2 * padding)) / (count - 1);
      positions.set(node.id, { x, y: GRAPH_TOP_PAD + layer * GRAPH_LAYER_HEIGHT, layer });
    });
  });
  return positions;
}

/**
 * Joins nodes and edges into a renderable model. The operator node exists
 * only when conversation was observed (and its director counterpart is
 * present), and no edge is kept that points at a node that does not exist.
 */
export function buildAgentGraph(
  agents: GraphAgent[],
  events: FeedEvent[],
  plan: GraphPlan | null | undefined,
  missionId: string,
): GraphModel {
  const nodes = deriveGraphNodes(agents);
  const derivedEdges = deriveGraphEdges(events, plan, missionId);
  const nodeIds = new Set(nodes.map((node) => node.id));
  const hasConversation = derivedEdges.some(
    (edge) => edge.kind === 'conversation' && nodeIds.has(edge.from),
  );
  if (hasConversation && !nodeIds.has(operatorNodeId(missionId))) {
    nodes.push(operatorNode(missionId));
    nodeIds.add(operatorNodeId(missionId));
  }
  const edges = derivedEdges.filter(
    (edge) => nodeIds.has(edge.from) && nodeIds.has(edge.to) && edge.from !== edge.to,
  );
  return { nodes, edges };
}
