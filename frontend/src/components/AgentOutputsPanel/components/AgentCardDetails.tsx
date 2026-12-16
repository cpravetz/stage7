import type { AgentInfo, Plan } from '../types';
import { displayAgentName, findActiveTaskTitle, getOversightRoleIcon, getOversightRoleLabel } from '../utils';
import type { AgentCardEvent } from './agentCardHelpers';

export function AgentCardRoleBadge({ agent }: { agent: AgentInfo }) {
  const icon = getOversightRoleIcon(agent.role || '');
  const label = getOversightRoleLabel(agent.role || '');
  if (icon && label) {
    return (
      <span className="muted" style={{ marginLeft: 8, display: 'flex', alignItems: 'center', gap: 4 }}>
        {icon} <span>{label}</span>
      </span>
    );
  }
  if (agent.role) return <span className="muted" style={{ marginLeft: 8 }}>({agent.role})</span>;
  return null;
}

export function AgentCardHeader({ agent }: { agent: AgentInfo }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
      <div>
        <strong>{displayAgentName(agent.name, agent.id)}</strong>
        <AgentCardRoleBadge agent={agent} />
        {agent.status && <span className={`badge ${agent.status}`} style={{ marginLeft: 8 }}>{agent.status}</span>}
      </div>
    </div>
  );
}

interface AgentCardProgressProps {
  agent: AgentInfo;
  plan: Plan | null | undefined;
}

export function AgentCardProgress({ agent, plan }: AgentCardProgressProps) {
  if (!agent.activeTaskId) return null;
  return (
    <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
      <strong>In progress:</strong>{' '}
      {findActiveTaskTitle(plan, agent.activeTaskId) || agent.activeTaskId}
      {agent.progress && (
        <span>{` — ${agent.progress.brainCalls || 0} Brain calls, ${agent.progress.toolCalls || 0} tool actions${agent.progress.lastAction ? `; last: ${agent.progress.lastAction}` : ''}`}</span>
      )}
    </div>
  );
}

export function AgentCardError({ agent }: { agent: AgentInfo }) {
  if (!agent.lastError) return null;
  return (
    <div className="error" role="status" style={{ fontSize: 12, marginTop: 8 }}>
      Latest task error: {agent.lastError}
    </div>
  );
}

export function AgentCardRecentOutput({ recentOutputs }: { recentOutputs: AgentCardEvent[] }) {
  return (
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
  );
}
