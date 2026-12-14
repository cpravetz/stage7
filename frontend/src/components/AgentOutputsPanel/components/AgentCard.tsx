import { memo, Fragment } from 'react';
import type { AgentInfo, Plan } from '../types';
import {
  displayAgentName,
  getOversightRoleIcon,
  getOversightRoleLabel,
  getCompletedTaskTitle,
  getThought,
  isReasoningEvent,
  getReasoningDedupeKey,
  LIFECYCLE_EVENT_TYPES,
  findActiveTaskTitle,
} from '../utils';

interface AgentCardProps {
  agent: AgentInfo;
  events: Array<{ type: string; source?: string; message: string; timestamp?: number; metadata?: Record<string, unknown>; id?: string }>;
  plan: Plan | null | undefined;
}

const AgentCard = memo(function AgentCard({ agent, events, plan }: AgentCardProps) {
  const completedTasks = events
    .filter((event) => event.type === 'task_completed' || event.type === 'task_incomplete' || event.type === 'task_failed')
    .map((event) => ({ event, title: getCompletedTaskTitle(event) }))
    .filter((item): item is { event: typeof events[number]; title: string } => !!item.title)
    .slice(-4);

  const decisionEvents = events.filter((event) =>
    event.type === 'monologue' || event.type === 'plan_generated' || event.type === 'planner_started' || event.type === 'planner_progress'
    || event.type === 'phase_plan_amended' || event.type === 'phase_completed' || event.type === 'phase_approved' || event.type === 'phase_rejected'
    || event.type === 'approval_requested' || event.type === 'approval_approved' || event.type === 'approval_rejected'
    || event.type === 'task_started' || event.type === 'clarification_needed'
    || event.type === 'question_asked'
    || event.type === 'agent_delegation' || event.type === 'agent_acknowledgement' || event.type === 'agent_response' || event.type === 'agent_error'
  ).slice(-6);

  const recentOutputs = events
    .filter((ev) => (
      (!isReasoningEvent(ev) && !LIFECYCLE_EVENT_TYPES.has(ev.type))
      || ((ev.type === 'task_completed' || ev.type === 'task_incomplete') && typeof ev.metadata?.output === 'string')
    ))
    .slice(-4);

  const icon = getOversightRoleIcon(agent.role || '');
  const label = getOversightRoleLabel(agent.role || '');

  const roleBadge = (() => {
    if (icon && label) {
      return (
        <span className="muted" style={{ marginLeft: 8, display: 'flex', alignItems: 'center', gap: 4 }}>
          {icon} <span>{label}</span>
        </span>
      );
    }
    if (agent.role) {
      return <span className="muted" style={{ marginLeft: 8 }}>({agent.role})</span>;
    }
    return null;
  })();

  const renderActivityContent = () => {
    if (completedTasks.length === 0 && decisionEvents.length === 0) {
      return <div className="muted" style={{ fontSize: 12 }}>No recorded activities yet</div>;
    }
    const seen = new Set<string>();
    const dedupedDecisions = decisionEvents.filter((event) => {
      const key = getReasoningDedupeKey(event);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const decisionElements = dedupedDecisions.map((event, idx) => {
      const eventId = (event as { id?: string }).id || String(event.timestamp || idx);
      const thoughtText = event.type === 'question_asked'
        ? (event.metadata?.question as string) || event.message
        : getThought(event) || event.message;
      return (
        <div key={`decision-${eventId}-${idx}`} className="muted" style={{ fontSize: 12, marginBottom: 8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          <span style={{ marginRight: 6 }}>[{new Date(event.timestamp || Date.now()).toLocaleTimeString()}]</span>
          <span>{thoughtText}</span>
        </div>
      );
    });
    return (
      <Fragment>
        {completedTasks.map(({ event, title }, idx) => (
          <div key={`task-${event.timestamp}-${idx}-${title}`} className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
            <span style={{ marginRight: 6 }}>[{new Date(event.timestamp || Date.now()).toLocaleTimeString()}]</span>
            <span>{event.type === 'task_failed' ? 'Failed' : event.type === 'task_incomplete' ? 'Incomplete' : 'Completed'}: {title}</span>
          </div>
        ))}
        {decisionEvents.length > 0 && (
          <div style={{ marginTop: completedTasks.length > 0 ? 4 : 0 }}>
            <div className="muted" style={{ fontSize: 11, marginBottom: 4, fontWeight: 600 }}>Decisions & reasoning</div>
            {decisionElements}
          </div>
        )}
      </Fragment>
    );
  };

  return (
    <li style={{ borderBottom: '1px solid #eee', padding: '6px 0' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <strong>{displayAgentName(agent.name, agent.id)}</strong>
          {roleBadge}
          {agent.status && <span className={`badge ${agent.status}`} style={{ marginLeft: 8 }}>{agent.status}</span>}
        </div>
      </div>
      <div style={{ marginTop: 8 }}>
        <strong style={{ fontSize: 12 }}>Activity</strong>
        <div style={{ marginTop: 6 }}>
          {renderActivityContent()}
        </div>
      </div>
      {agent.activeTaskId && (
        <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
          <strong>In progress:</strong>{' '}
          {findActiveTaskTitle(plan, agent.activeTaskId) || agent.activeTaskId}
          {agent.progress && (
            <span>{` — ${agent.progress.brainCalls || 0} Brain calls, ${agent.progress.toolCalls || 0} tool actions${agent.progress.lastAction ? `; last: ${agent.progress.lastAction}` : ''}`}</span>
          )}
        </div>
      )}
      {agent.lastError && (
        <div className="error" role="status" style={{ fontSize: 12, marginTop: 8 }}>
          Latest task error: {agent.lastError}
        </div>
      )}
      <div style={{ marginTop: 8 }}>
        <strong style={{ fontSize: 12 }}>Recent output</strong>
        <div style={{ marginTop: 6 }}>
          {recentOutputs.map((ev, i) => (
            <div key={i} className="muted" style={{ fontSize: 12, marginBottom: 8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              <span style={{ marginRight: 6 }}>[{new Date(ev.timestamp || Date.now()).toLocaleTimeString()}]</span>
              <span>{typeof ev.metadata?.output === 'string' ? ev.metadata.output : ev.message}</span>
            </div>
          ))}
          {recentOutputs.length === 0 && (
            <div className="muted" style={{ fontSize: 12 }}>No recorded outputs</div>
          )}
        </div>
      </div>
    </li>
  );
});

export default AgentCard;
