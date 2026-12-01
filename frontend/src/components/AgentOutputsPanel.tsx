import { memo, useEffect, useRef, useMemo, useState } from 'react';
import { useFeedStore } from '../stores/feedStore';
import { canonicalAgentRoleKey, interactionQuestionText, missionAgentRoleLabel, userFacingTaskTitle } from '../utils/missionEvents';
import { fetchJSON } from '../utils/api';
import { AgentNetworkGraph } from './AgentNetworkGraph';
import { agentNodeLabel, buildAgentGraph, layeredLayout, type GraphPlan } from '../utils/agentGraph';

interface AgentInfo {
  id: string;
  name?: string;
  role?: string;
  status?: string;
  lastError?: string;
  activeTaskId?: string;
  progress?: { brainCalls?: number; toolCalls?: number; lastAction?: string };
}

interface PlanTask {
  id: string;
  title: string;
  agentRole?: string;
  dependsOnTaskIds?: string[];
}

interface PlanPhase {
  id: string;
  tasks: PlanTask[];
}

interface Plan {
  phases: PlanPhase[];
}

interface AgentOutputsPanelProps {
  missionId: string;
  missionStatus?: string;
  plan?: Plan | null;
}

type AgentLike = {
  id: string;
  name?: string;
  role?: string;
  agentRole?: string;
  type?: string;
  status?: string;
  lastError?: string;
  activeTaskId?: string;
  progress?: { brainCalls?: number; toolCalls?: number; lastAction?: string };
  metadata?: Record<string, unknown>;
};

function displayAgentName(name: string | undefined, fallback = ''): string {
  const value = (name || fallback).trim();
  return value ? missionAgentRoleLabel(value) : '';
}

function canonicalRole(role: string): string {
  return canonicalAgentRoleKey(role) || 'agent';
}

function chooseStatus(left?: string, right?: string): string | undefined {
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

function getOversightRoleIcon(role: string): string {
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

function getOversightRoleLabel(role: string): string {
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

function getThought(event: { type: string; message: string; metadata?: Record<string, unknown> }): string | undefined {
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

function getCompletedTaskTitle(event: { metadata?: Record<string, unknown> }): string | undefined {
  const title = event.metadata?.taskTitle || event.metadata?.taskId;
  if (typeof title !== 'string' || !title.trim()) return undefined;
  const friendly = userFacingTaskTitle(title.trim(), typeof event.metadata?.taskId === 'string' ? event.metadata.taskId : undefined);
  return friendly.length > 120 ? `${friendly.slice(0, 117)}...` : friendly;
}

function extractAgents(data: unknown): AgentLike[] {
  if (Array.isArray(data)) return data as AgentLike[];
  if (data && typeof data === 'object') {
    const maybe = (data as { agents?: unknown }).agents;
    if (Array.isArray(maybe)) return maybe as AgentLike[];
  }
  return [];
}

function extractAgentsFromPlan(plan: Plan | null | undefined, missionId: string): AgentInfo[] {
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

function inferAgentRole(event: { type: string; metadata?: Record<string, unknown> }): string | undefined {
  const role = typeof event.metadata?.agentRole === 'string' ? event.metadata.agentRole : undefined;
  if (role && role.trim()) return role;
  if (event.type.startsWith('planner_') || event.type === 'plan_generated') return 'planner';
  if (event.type.startsWith('phase_') || event.type.startsWith('approval_')) return 'mission-director';
  if (event.type === 'mission_started' || event.type === 'mission_completed' || event.type === 'mission_failed' || event.type === 'mission_canceled' || event.type === 'mission_incomplete' || event.type === 'mission_needs_review' || event.type === 'mission_paused' || event.type === 'mission_resumed') return 'mission-director';
  if (event.type === 'agent_delegation' || event.type === 'agent_acknowledgement' || event.type === 'agent_response' || event.type === 'agent_error') return 'mission-director';
  return undefined;
}

function defaultAgentName(role: string): string {
  const r = role.toLowerCase().replace(/[_\s]+/g, '-');
  if (r === 'planner') return 'Mission Planner';
  if (r === 'mission-director' || r === 'director') return 'Mission Director';
  if (r === 'phase-reviewer' || r === 'phase-review') return 'Phase Reviewer';
  if (r === 'mission-evaluator') return 'Mission Evaluator';
  if (r === 'mission-executor' || r === 'assistant') return 'Mission Executor';
  return displayAgentName(role);
}

function extractAgentsFromEvents(events: Array<{ type: string; missionId?: string; source?: string; timestamp?: number; metadata?: Record<string, unknown> }>, missionId: string): AgentInfo[] {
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

// Roles that are architectural elements or system processes, not
// task-executing agents. They should not appear as agent cards.
// Roles that are purely internal/system processes and should not appear as agent cards.
// Oversight roles (mission-director, mission-evaluator, phase-reviewer) are surfaced when active.
const SYSTEM_ROLES = new Set(['brain']);

const LIFECYCLE_EVENT_TYPES = new Set([
  'task_started', 'task_completed', 'task_incomplete', 'task_failed',
  'planner_started', 'plan_generated', 'planner_progress',
  'phase_started', 'phase_completed', 'phase_approved', 'phase_rejected', 'phase_plan_amended',
  'approval_requested', 'approval_approved', 'approval_rejected',
  'mission_started', 'mission_completed', 'mission_failed', 'mission_canceled',
  'mission_paused', 'mission_resumed', 'mission_incomplete', 'mission_needs_review',
  'clarification_needed', 'question_asked', 'cost_estimate',
]);

function isReasoningEvent(e: { type: string; message: string; metadata?: Record<string, unknown> }): boolean {
  if (e.type === 'monologue') return true;
  if (e.type === 'planner_progress') return !!getThought(e);
  if (LIFECYCLE_EVENT_TYPES.has(e.type)) return false;
  return !!getThought(e);
}

// Dedupe key for reasoning/decision items to avoid duplicate director traces
function getReasoningDedupeKey(event: { type: string; message: string; timestamp?: number; metadata?: Record<string, unknown>; id?: string }): string {
  const role = typeof event.metadata?.agentRole === 'string' ? event.metadata.agentRole : '';
  const phaseId = typeof event.metadata?.phaseId === 'string' ? event.metadata.phaseId : '';
  const taskId = typeof event.metadata?.taskId === 'string' ? event.metadata.taskId : '';
  const kind = typeof event.metadata?.kind === 'string' ? event.metadata.kind : '';
  const decision = typeof event.metadata?.decision === 'string' ? event.metadata.decision : '';
  const stableId = typeof event.id === 'string' && event.id ? event.id : `${Math.floor((event.timestamp || 0) / 1000)}`;
  const thought = getThought(event) || event.message || '';
  return `${role}|${phaseId}|${taskId}|${kind}|${decision}|${stableId}|${thought.slice(0, 200)}`;
}


function agentsEqual(a: AgentInfo[], b: AgentInfo[]): boolean {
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

// Build the agent list from mission events and the plan. Purely event-driven:
// the feed store pushes new events over the websocket and the plan/status come
// from the mission detail store. No network polling happens here.
function computeSourceAgents(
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

type GraphView = 'list' | 'graph';

const AgentOutputsPanel = ({ missionId, missionStatus, plan }: AgentOutputsPanelProps) => {
  const events = useFeedStore((s) => s.events);
  const [view, setView] = useState<GraphView>('list');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const eventsRef = useRef(events);
  const agentsRef = useRef<AgentInfo[]>([]);
  const mountedRef = useRef(true);

  useEffect(() => {
    eventsRef.current = events;
  }, [events]);

  // Event-driven derivation from the feed store (websocket) + plan + status.
  // Re-runs only when events, plan, or mission status change — no polling.
  useEffect(() => {
    const newAgents = computeSourceAgents(eventsRef.current, plan, missionId, missionStatus);
    if (!agentsEqual(newAgents, agentsRef.current)) {
      agentsRef.current = newAgents;
      setAgents(newAgents);
    }
    setLoading(false);
  }, [events, missionId, missionStatus, plan]);

  useEffect(() => {
    // One initial API fetch on mount to enrich with runtime progress data.
    void refreshAgent();
    return () => { mountedRef.current = false; };
  }, []);

  // Selection is transient: a new mission has no node to keep selected.
  useEffect(() => {
    setSelectedNodeId(null);
  }, [missionId]);

  const refreshAgent = async () => {
    setError(null);
    setLoading(true);
    try {
      const data = await fetchJSON<unknown>(`/api/agent-runtime/missions/${encodeURIComponent(missionId)}/agents`);
      if (!mountedRef.current) return;
      const apiAgents = extractAgents(data).map((a) => ({
        id: `agent-${missionId}-${canonicalRole(a.role || a.agentRole || (a.metadata?.agentRole as string | undefined) || a.type || a.name || a.id)}`,
        name: displayAgentName(a.name, a.id),
        role: a.role || a.agentRole || (a.metadata?.agentRole as string | undefined) || a.type,
        status: a.status,
        lastError: a.lastError,
        activeTaskId: a.activeTaskId,
        progress: a.progress,
      }));
      const baseAgents = computeSourceAgents(eventsRef.current, plan, missionId, missionStatus);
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
      const refreshedAgents = Array.from(merged.values());
      if (!agentsEqual(refreshedAgents, agentsRef.current)) {
        agentsRef.current = refreshedAgents;
        setAgents(refreshedAgents);
      }
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  const eventsByAgent = useMemo(() => {
    const map = new Map<string, Array<{ type: string; source?: string; message: string; timestamp?: number; metadata?: Record<string, unknown>; id?: string }>>();
    for (const e of events.filter((ev) => ev.missionId === missionId)) {
      const role = inferAgentRole(e);
      const key = role
        ? `agent-${missionId}-${canonicalRole(role)}`
        : (e.metadata?.agentId as string | undefined) || e.source || 'unknown';
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(e);
    }
    for (const agentEvents of map.values()) {
      agentEvents.sort((left, right) => (left.timestamp || 0) - (right.timestamp || 0));
    }
    return map;
  }, [events, missionId]);

  // Graph model is a pure function of (agents, events, plan): a websocket
  // tick that changes neither agents nor mission-scoped events cannot
  // reshuffle nodes or edges.
  const graph = useMemo(
    () => buildAgentGraph(agents, events, plan as GraphPlan | null | undefined, missionId),
    [agents, events, plan, missionId],
  );
  const layout = useMemo(
    () => layeredLayout(graph.nodes, graph.edges),
    [graph.nodes, graph.edges],
  );

  // An emptied graph (mission changed, agents gone) has no node to keep selected.
  useEffect(() => {
    if (selectedNodeId && !graph.nodes.some((node) => node.id === selectedNodeId)) {
      setSelectedNodeId(null);
    }
  }, [graph.nodes, selectedNodeId]);

  if (loading && agents.length === 0) return <div className="agent-outputs-panel">Loading agents...</div>;
  if (error && agents.length === 0) return <div className="agent-outputs-panel error">{error}</div>;

  const header = (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '6px 0' }}>
      <h4 style={{ margin: 0 }}>Agents</h4>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <div role="group" aria-label="Agent view" style={{ display: 'flex', gap: 0 }}>
          <button
            onClick={() => setView('list')}
            aria-pressed={view === 'list'}
            style={{ fontSize: 12, fontWeight: view === 'list' ? 700 : 400, border: '1px solid #ccc', borderRight: 'none', borderRadius: '4px 0 0 4px', padding: '2px 10px', background: view === 'list' ? '#e2e8f0' : '#fff' }}
          >
            List
          </button>
          <button
            onClick={() => setView('graph')}
            aria-pressed={view === 'graph'}
            style={{ fontSize: 12, fontWeight: view === 'graph' ? 700 : 400, border: '1px solid #ccc', borderRadius: '0 4px 4px 0', padding: '2px 10px', background: view === 'graph' ? '#e2e8f0' : '#fff' }}
          >
            Graph
          </button>
        </div>
        <button onClick={() => refreshAgent()} style={{ fontSize: 12 }}>Refresh</button>
      </div>
    </div>
  );

  const selectedAgent = selectedNodeId ? agents.find((a) => a.id === selectedNodeId) : undefined;
  const selectedEvents = selectedAgent ? eventsByAgent.get(selectedAgent.id) || [] : [];
  const selectedTaskEvents = selectedEvents.filter((e) => e.type === 'task_started' || e.type === 'task_completed' || e.type === 'task_incomplete' || e.type === 'task_failed').length;

  const renderDetailStrip = () => {
    if (!selectedAgent) return null;
    const latest = selectedEvents[selectedEvents.length - 1];
    return (
      <div
        data-testid="agent-detail-strip"
        style={{ marginTop: 8, padding: '8px 10px', border: '1px solid #e2e8f0', borderRadius: 6, background: '#f8fafc', fontSize: 12 }}
      >
        <div style={{ fontWeight: 600 }}>
          {agentNodeLabel(selectedAgent)}
          {selectedAgent.status && <span className={`badge ${selectedAgent.status}`} style={{ marginLeft: 8 }}>{selectedAgent.status}</span>}
        </div>
        <div className="muted" style={{ marginTop: 4 }}>
          Role: {selectedAgent.role || 'unknown'} · {selectedTaskEvents} task{selectedTaskEvents === 1 ? '' : 's'}
          {selectedAgent.progress && ` · brain calls ${selectedAgent.progress.brainCalls || 0} · tool calls ${selectedAgent.progress.toolCalls || 0}`}
        </div>
        {latest && (
          <div className="muted" style={{ marginTop: 4 }}>
            Last: {latest.message}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="agent-outputs-panel">
      {header}
      {error && <div className="error" role="alert">{error}</div>}
      {agents.length === 0 && <div className="muted">No agents recorded for this mission.</div>}
      {view === 'graph' && agents.length > 0 && (
        <>
          <AgentNetworkGraph
            nodes={graph.nodes}
            edges={graph.edges}
            layout={layout}
            selectedNodeId={selectedNodeId}
            onSelectNode={(nodeId) => setSelectedNodeId((current) => (current === nodeId ? null : nodeId))}
          />
          {renderDetailStrip()}
        </>
      )}
      {view === 'list' && (
      <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
        {agents.map((a) => (
          <li key={a.id} style={{ borderBottom: '1px solid #eee', padding: '6px 0' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <strong>{displayAgentName(a.name, a.id)}</strong>
                {(() => {
                  const icon = getOversightRoleIcon(a.role || '');
                  const label = getOversightRoleLabel(a.role || '');
                  if (icon && label) {
                    return (
                      <span className="muted" style={{ marginLeft: 8, display: 'flex', alignItems: 'center', gap: 4 }}>
                        {icon} <span>{label}</span>
                      </span>
                    );
                  }
                  if (a.role) {
                    return <span className="muted" style={{ marginLeft: 8 }}>({a.role})</span>;
                  }
                  return null;
                })()}
                {a.status && <span className={`badge ${a.status}`} style={{ marginLeft: 8 }}>{a.status}</span>}
              </div>
            </div>
            <div style={{ marginTop: 8 }}>
              <strong style={{ fontSize: 12 }}>Activity</strong>
              <div style={{ marginTop: 6 }}>
                {(() => {
                  const evs = eventsByAgent.get(a.id) || eventsByAgent.get(a.role || '') || [];
                  const completedTasks = evs
                    .filter((event) => event.type === 'task_completed' || event.type === 'task_incomplete' || event.type === 'task_failed')
                    .map((event) => ({ event, title: getCompletedTaskTitle(event) }))
                    .filter((item): item is { event: typeof evs[number]; title: string } => !!item.title)
                    .slice(-4);
                  const decisionEvents = evs.filter((event) =>
                    event.type === 'monologue' || event.type === 'plan_generated' || event.type === 'planner_started' || event.type === 'planner_progress'
                    || event.type === 'phase_plan_amended' || event.type === 'phase_completed' || event.type === 'phase_approved' || event.type === 'phase_rejected'
                    || event.type === 'approval_requested' || event.type === 'approval_approved' || event.type === 'approval_rejected'
                    || event.type === 'task_started' || event.type === 'clarification_needed'
                    || event.type === 'question_asked'
                    || event.type === 'agent_delegation' || event.type === 'agent_acknowledgement' || event.type === 'agent_response' || event.type === 'agent_error'
                  ).slice(-6);
                  if (completedTasks.length === 0 && decisionEvents.length === 0) {
                    return <div className="muted" style={{ fontSize: 12 }}>No recorded activities yet</div>;
                  }
                  return (
                    <>
                      {completedTasks.map(({ event, title }, idx) => (
                        <div key={`task-${event.timestamp}-${idx}-${title}`} className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
                          <span style={{ marginRight: 6 }}>[{new Date(event.timestamp || Date.now()).toLocaleTimeString()}]</span>
                          <span>{event.type === 'task_failed' ? 'Failed' : event.type === 'task_incomplete' ? 'Incomplete' : 'Completed'}: {title}</span>
                        </div>
                      ))}
                      {decisionEvents.length > 0 && (
                        <div style={{ marginTop: completedTasks.length > 0 ? 4 : 0 }}>
                          <div className="muted" style={{ fontSize: 11, marginBottom: 4, fontWeight: 600 }}>Decisions & reasoning</div>
                          {(() => {
                            // Dedupe decision events at component level
                            const seen = new Set<string>();
                            const deduped = decisionEvents.filter((event) => {
                              const key = getReasoningDedupeKey(event);
                              if (seen.has(key)) return false;
                              seen.add(key);
                              return true;
                            });
                            return deduped.map((event, idx) => (
                              <div key={`decision-${String((event as { id?: string }).id || event.timestamp || idx)}-${idx}`} className="muted" style={{ fontSize: 12, marginBottom: 8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                                <span style={{ marginRight: 6 }}>[{new Date(event.timestamp || Date.now()).toLocaleTimeString()}]</span>
                                <span>{event.type === 'question_asked' ? interactionQuestionText(event) : getThought(event) || event.message}</span>
                              </div>
                            ));
                          })()}
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
            </div>
            {a.activeTaskId && (
              <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
                <strong>In progress:</strong>{' '}
                {plan?.phases.flatMap((phase) => phase.tasks).find((task) =>
                  a.activeTaskId?.endsWith(`:${task.id}`),
                )?.title || a.activeTaskId}
                {a.progress && (
                  <span>{` — ${a.progress.brainCalls || 0} Brain calls, ${a.progress.toolCalls || 0} tool actions${a.progress.lastAction ? `; last: ${a.progress.lastAction}` : ''}`}</span>
                )}
              </div>
            )}
            {a.lastError && (
              <div className="error" role="status" style={{ fontSize: 12, marginTop: 8 }}>
                Latest task error: {a.lastError}
              </div>
            )}
            <div style={{ marginTop: 8 }}>
              <strong style={{ fontSize: 12 }}>Recent output</strong>
              <div style={{ marginTop: 6 }}>
                {((eventsByAgent.get(a.id) || eventsByAgent.get(a.role || '') || [])
                  .filter((ev) => (
                    (!isReasoningEvent(ev) && !LIFECYCLE_EVENT_TYPES.has(ev.type))
                    || ((ev.type === 'task_completed' || ev.type === 'task_incomplete') && typeof ev.metadata?.output === 'string')
                  ))
                  .slice(-4)).map((ev, i) => (
                  <div key={i} className="muted" style={{ fontSize: 12, marginBottom: 8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                    <span style={{ marginRight: 6 }}>[{new Date(ev.timestamp || Date.now()).toLocaleTimeString()}]</span>
                    <span>{typeof ev.metadata?.output === 'string' ? ev.metadata.output : ev.message}</span>
                  </div>
                ))}
                {((eventsByAgent.get(a.id) || eventsByAgent.get(a.role || '') || [])
                  .filter((ev) => (
                    (!isReasoningEvent(ev) && !LIFECYCLE_EVENT_TYPES.has(ev.type))
                    || ((ev.type === 'task_completed' || ev.type === 'task_incomplete') && typeof ev.metadata?.output === 'string')
                  )).length === 0) && (
                  <div className="muted" style={{ fontSize: 12 }}>No recorded outputs</div>
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
      )}
    </div>
  );
};

export default memo(AgentOutputsPanel);
