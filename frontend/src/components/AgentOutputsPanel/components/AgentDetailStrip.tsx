import { memo } from 'react';
import type { AgentInfo } from '../types';
import { agentNodeLabel } from '../../../utils/agentGraph';

interface AgentDetailStripProps {
  agent: AgentInfo | undefined;
  events: Array<{ type: string; source?: string; message: string; timestamp?: number; metadata?: Record<string, unknown>; id?: string }>;
}

const AgentDetailStrip = memo(function AgentDetailStrip({ agent, events }: AgentDetailStripProps) {
  if (!agent) return null;
  const latest = events[events.length - 1];
  const selectedTaskEvents = events.filter((e) => e.type === 'task_started' || e.type === 'task_completed' || e.type === 'task_incomplete' || e.type === 'task_failed').length;

  return (
    <div
      data-testid="agent-detail-strip"
      style={{ marginTop: 8, padding: '8px 10px', border: '1px solid #e2e8f0', borderRadius: 6, background: '#f8fafc', fontSize: 12 }}
    >
      <div style={{ fontWeight: 600 }}>
        {agentNodeLabel(agent)}
        {agent.status && <span className={`badge ${agent.status}`} style={{ marginLeft: 8 }}>{agent.status}</span>}
      </div>
      <div className="muted" style={{ marginTop: 4 }}>
        Role: {agent.role || 'unknown'} · {selectedTaskEvents} task{selectedTaskEvents === 1 ? '' : 's'}
        {agent.progress && ` · brain calls ${agent.progress.brainCalls || 0} · tool calls ${agent.progress.toolCalls || 0}`}
      </div>
      {latest && (
        <div className="muted" style={{ marginTop: 4 }}>
          Last: {latest.message}
        </div>
      )}
    </div>
  );
});

export default AgentDetailStrip;
