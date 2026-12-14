import { memo } from 'react';
import type { AgentInfo, Plan } from '../types';
import AgentCard from './AgentCard';

interface AgentListViewProps {
  agents: AgentInfo[];
  eventsByAgent: Map<string, Array<{ type: string; source?: string; message: string; timestamp?: number; metadata?: Record<string, unknown>; id?: string }>>;
  plan: Plan | null | undefined;
}

const AgentListView = memo(function AgentListView({ agents, eventsByAgent, plan }: AgentListViewProps) {
  return (
    <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
      {agents.map((a) => (
        <AgentCard
          key={a.id}
          agent={a}
          events={eventsByAgent.get(a.id) || eventsByAgent.get(a.role || '') || []}
          plan={plan}
        />
      ))}
    </ul>
  );
});

export default AgentListView;
