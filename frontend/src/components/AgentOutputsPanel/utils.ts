import { canonicalAgentRoleKey, missionAgentRoleLabel, userFacingTaskTitle } from '../../utils/missionEvents';
import type { AgentLike, AgentInfo, Plan } from './types';

export type { AgentLike, AgentInfo, Plan };

export function displayAgentName(name: string | undefined, fallback = ''): string {
  const value = (name || fallback).trim();
  return value ? missionAgentRoleLabel(value) : '';
}

export function canonicalRole(role: string): string {
  return canonicalAgentRoleKey(role) || 'agent';
}

export function chooseStatus(left?: string, right?: string): string | undefined {
  const priority: Record<string, number> = {
    running: 5,
    waiting: 4,
    failed: 3,
    idle: 2,
    completed: 1,
    planned: 0,
  };
  if (!left) return right;
  if (!right) return left;
  return (priority[right] ?? 0) > (priority[left] ?? 0) ? right : left;
}

export function getOversightRoleIcon(role: string): string {
  const canonical = canonicalRole(role);
  switch (canonical) {
    case 'mission-director':
    case 'director':
      return '🎯';
    case 'planner':
      return '📋';
    case 'phase-reviewer':
    case 'phase-review':
      return '🔍';
    case 'mission-evaluator':
      return '⚖️';
    default:
      return '';
  }
}

export function getOversightRoleLabel(role: string): string {
  const canonical = canonicalRole(role);
  switch (canonical) {
    case 'mission-director':
    case 'director':
      return 'Director';
    case 'planner':
      return 'Planner';
    case 'phase-reviewer':
    case 'phase-review':
      return 'Reviewer';
    case 'mission-evaluator':
      return 'Evaluator';
    default:
      return '';
  }
}

export function getThought(event: { type: string; message: string; metadata?: Record<string, unknown> }): string | undefined {
  const nested = event.metadata?.data as Record<string, unknown> | undefined;
  const candidates = [
    event.metadata?.thought,
    nested?.thought,
    event.metadata?.reason,
    nested?.reason,
    event.metadata?.text,
    nested?.text,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  if (event.type === 'monologue' && typeof event.message === 'string' && event.message.trim()) {
    return event.message.trim();
  }
  return undefined;
}

export function getCompletedTaskTitle(event: { metadata?: Record<string, unknown> }): string | undefined {
  const title = event.metadata?.taskTitle || event.metadata?.taskId;
  if (typeof title !== 'string' || !title.trim()) return undefined;
  const friendly = userFacingTaskTitle(title.trim(), typeof event.metadata?.taskId === 'string' ? event.metadata.taskId : undefined);
  return friendly.length > 120 ? `${friendly.slice(0, 117)}...` : friendly;
}

export function extractAgents(data: unknown): AgentLike[] {
  if (Array.isArray(data)) return data as AgentLike[];
  if (data && typeof data === 'object') {
    const maybe = (data as { agents?: unknown }).agents;
    if (Array.isArray(maybe)) return maybe as AgentLike[];
  }
  return [];
}

export function extractAgentsFromPlan(plan: Plan | null | undefined, missionId: string): AgentInfo[] {
  if (!plan) return [];
  const agentMap = new Map<string, AgentInfo>();
  for (const phase of plan.phases) {
    for (const task of phase.tasks) {
      if (task.agentRole) {
        const agentId = `agent-${missionId}-${canonicalRole(task.agentRole)}`;
        if (!agentMap.has(agentId)) {
          agentMap.set(agentId, {
            id: agentId,
            name: displayAgentName(task.agentRole),
            role: displayAgentName(task.agentRole),
            status: 'planned',
          });
        }
      }
    }
  }
  return Array.from(agentMap.values());
}

export function inferAgentRole(event: { type: string; metadata?: Record<string, unknown> }): string | undefined {
  const role = typeof event.metadata?.agentRole === 'string' ? event.metadata.agentRole : undefined;
  if (role && role.trim()) return role;
  if (event.type.startsWith('planner_') || event.type === 'plan_generated') return 'planner';
  if (event.type.startsWith('phase_') || event.type.startsWith('approval_')) return 'mission-director';
  if (
    event.type === 'mission_started' ||
    event.type === 'mission_completed' ||
    event.type === 'mission_failed' ||
    event.type === 'mission_canceled' ||
    event.type === 'mission_incomplete' ||
    event.type === 'mission_needs_review' ||
    event.type === 'mission_paused' ||
    event.type === 'mission_resumed'
  ) return 'mission-director';
  if (
    event.type === 'agent_delegation' ||
    event.type === 'agent_acknowledgement' ||
    event.type === 'agent_response' ||
    event.type === 'agent_error'
  ) return 'mission-director';
  return undefined;
}

export function defaultAgentName(role: string): string {
  const r = role.toLowerCase().replace(/[_\s]+/g, '-');
  if (r === 'planner') return 'Mission Planner';
  if (r === 'mission-director' || r === 'director') return 'Mission Director';
  if (r === 'phase-reviewer' || r === 'phase-review') return 'Phase Reviewer';
  if (r === 'mission-evaluator') return 'Mission Evaluator';
  if (r === 'mission-executor' || r === 'assistant') return 'Mission Executor';
  return displayAgentName(role);
}

export function extractAgentsFromEvents(
  events: Array<{ type: string; missionId?: string; source?: string; timestamp?: number; metadata?: Record<string, unknown> }>,
  missionId: string
): AgentInfo[] {
  const agentMap = new Map<string, AgentInfo>();
  const missionEvents = events
    .filter((event) => event.missionId === missionId)
    .sort((left, right) => (left.timestamp || 0) - (right.timestamp || 0));
  for (const e of missionEvents) {
    const normalizedRoleRaw = inferAgentRole(e);
    if (!normalizedRoleRaw) continue;
    const normalizedRole = canonicalRole(normalizedRoleRaw);
    const agentId = `agent-${missionId}-${normalizedRole}`;
    const status = (e.metadata?.status as string | undefined) || (
      e.type === 'planner_started' || e.type === 'task_started' || e.type === 'planner_progress' ? 'running' :
      e.type === 'task_failed' ? 'failed' :
      e.type === 'task_incomplete' ? 'incomplete' :
      e.type === 'plan_generated' || e.type === 'task_completed' || e.type === 'phase_completed' || e.type === 'phase_approved' ? 'completed' :
      'planned'
    );
    const prev = agentMap.get(agentId);
    agentMap.set(agentId, {
      id: agentId,
      name: displayAgentName((e.metadata?.agentName as string | undefined) || prev?.name, defaultAgentName(normalizedRoleRaw)),
      role: defaultAgentName(normalizedRoleRaw),
      status: chooseStatus(prev?.status, status) || status,
    });
  }
  return Array.from(agentMap.values());
}

export const SYSTEM_ROLES = new Set(['brain']);

export const LIFECYCLE_EVENT_TYPES = new Set([
  'task_started', 'task_completed', 'task_incomplete', 'task_failed',
  'planner_started', 'plan_generated', 'planner_progress',
  'phase_started', 'phase_completed', 'phase_approved', 'phase_rejected', 'phase_plan_amended',
  'approval_requested', 'approval_approved', 'approval_rejected',
  'mission_started', 'mission_completed', 'mission_failed', 'mission_canceled',
  'mission_paused', 'mission_resumed', 'mission_incomplete', 'mission_needs_review',
  'clarification_needed', 'question_asked', 'cost_estimate',
]);

export function isReasoningEvent(e: { type: string; message: string; metadata?: Record<string, unknown> }): boolean {
  if (e.type === 'monologue') return true;
  if (e.type === 'planner_progress') return !!getThought(e);
  if (LIFECYCLE_EVENT_TYPES.has(e.type)) return false;
  return !!getThought(e);
}

export function getReasoningDedupeKey(event: { type: string; message: string; timestamp?: number; metadata?: Record<string, unknown>; id?: string }): string {
  const role = typeof event.metadata?.agentRole === 'string' ? event.metadata.agentRole : '';
  const phaseId = typeof event.metadata?.phaseId === 'string' ? event.metadata.phaseId : '';
  const taskId = typeof event.metadata?.taskId === 'string' ? event.metadata.taskId : '';
  const kind = typeof event.metadata?.kind === 'string' ? event.metadata.kind : '';
  const decision = typeof event.metadata?.decision === 'string' ? event.metadata.decision : '';
  const stableId = typeof event.id === 'string' && event.id ? event.id : `${Math.floor((event.timestamp || 0) / 1000)}`;
  const thought = getThought(event) || event.message || '';
  return `${role}|${phaseId}|${taskId}|${kind}|${decision}|${stableId}|${thought.slice(0, 200)}`;
}

export function agentsEqual(a: AgentInfo[], b: AgentInfo[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const a1 = a[i];
    const a2 = b[i];
    if (a1.id !== a2.id || a1.name !== a2.name || a1.role !== a2.role || a1.status !== a2.status ||
        a1.lastError !== a2.lastError || a1.activeTaskId !== a2.activeTaskId) {
      return false;
    }
    const p1 = a1.progress;
    const p2 = a2.progress;
    if ((p1?.brainCalls !== p2?.brainCalls) || (p1?.toolCalls !== p2?.toolCalls) || (p1?.lastAction !== p2?.lastAction)) {
      return false;
    }
  }
  return true;
}

export function computeSourceAgents(
  events: Array<{ type: string; missionId?: string; timestamp?: number; metadata?: Record<string, unknown> }>,
  plan: Plan | null | undefined,
  missionId: string,
  missionStatus?: string,
): AgentInfo[] {
  const eventAgents = extractAgentsFromEvents(events, missionId)
    .filter((agent) => !SYSTEM_ROLES.has(canonicalRole(String(agent.role || ''))));
  const planAgents = extractAgentsFromPlan(plan, missionId)
    .filter((agent) => !SYSTEM_ROLES.has(canonicalRole(String(agent.role || ''))));
  const merged = new Map<string, AgentInfo>();
  for (const agent of eventAgents) merged.set(agent.id, agent);
  for (const agent of planAgents) {
    if (!merged.has(agent.id)) merged.set(agent.id, { ...agent, status: agent.status || 'planned' });
  }
  if (missionStatus === 'running') {
    if (!merged.has(`agent-${missionId}-planner`)) merged.set(`agent-${missionId}-planner`, { id: `agent-${missionId}-planner`, name: 'Mission Planner', role: 'planner', status: 'planning' });
    if (!merged.has(`agent-${missionId}-mission-director`)) merged.set(`agent-${missionId}-mission-director`, { id: `agent-${missionId}-mission-director`, name: 'Mission Director', role: 'mission-director', status: 'running' });
  }
  if (missionStatus === 'completed' || missionStatus === 'failed' || missionStatus === 'canceled' || missionStatus === 'incomplete' || missionStatus === 'awaiting_review' || missionStatus === 'needs_review') {
    for (const [id, agent] of merged.entries()) {
      const role = canonicalRole(String(agent.role || ''));
      if (role === 'planner') merged.set(id, { ...agent, status: missionStatus === 'failed' ? (agent.status === 'failed' ? 'failed' : 'completed') : 'completed' });
      else merged.set(id, { ...agent, status: agent.status === 'failed' ? 'failed' : 'completed' });
    }
  }
  return Array.from(merged.values());
}

export function mergeApiAgents(
  baseAgents: AgentInfo[],
  apiAgents: AgentInfo[],
  missionStatus?: string
): AgentInfo[] {
  const merged = new Map<string, AgentInfo>();
  for (const a of baseAgents) merged.set(a.id, { ...a });
  for (const a of apiAgents) {
    const current = merged.get(a.id);
    merged.set(a.id, {
      ...current,
      ...a,
      name: a.name || current?.name,
      role: a.role || current?.role,
      status: chooseStatus(current?.status, a.status),
      activeTaskId: a.activeTaskId || current?.activeTaskId,
      progress: a.progress || current?.progress,
      lastError: a.lastError !== undefined ? a.lastError : current?.lastError,
    });
  }
  if (missionStatus === 'completed' || missionStatus === 'failed' || missionStatus === 'canceled' || missionStatus === 'incomplete' || missionStatus === 'awaiting_review' || missionStatus === 'needs_review') {
    for (const [id, agent] of merged.entries()) {
      const role = canonicalRole(String(agent.role || ''));
      if (role === 'planner') merged.set(id, { ...agent, status: missionStatus === 'failed' ? (agent.status === 'failed' ? 'failed' : 'completed') : 'completed' });
      else merged.set(id, { ...agent, status: agent.status === 'failed' ? 'failed' : 'completed' });
    }
  }
  return Array.from(merged.values());
}

export function findActiveTaskTitle(plan: Plan | null | undefined, activeTaskId: string | undefined): string | undefined {
  if (!plan || !activeTaskId) return undefined;
  return plan.phases
    .flatMap((phase) => phase.tasks)
    .find((task) => activeTaskId?.endsWith(`:${task.id}`))?.title;
}
