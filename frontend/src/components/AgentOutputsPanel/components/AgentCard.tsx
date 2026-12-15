import { memo } from 'react';
import type { AgentInfo, Plan } from '../types';
import { AgentCardActivity } from './AgentCardActivity';
import { AgentCardError, AgentCardHeader, AgentCardProgress, AgentCardRecentOutput } from './AgentCardDetails';
import { getCompletedTasks, getDecisionEvents, getRecentOutputs, type AgentCardEvent } from './agentCardHelpers';

interface AgentCardProps {
  agent: AgentInfo;
  events: AgentCardEvent[];
  plan: Plan | null | undefined;
}

const AgentCard = memo(function AgentCard({ agent, events, plan }: AgentCardProps) {
  const completedTasks = getCompletedTasks(events);
  const decisionEvents = getDecisionEvents(events);
  const recentOutputs = getRecentOutputs(events);
  return (
    <li style={{ borderBottom: '1px solid #eee', padding: '6px 0' }}>
      <AgentCardHeader agent={agent} />
      <div style={{ marginTop: 8 }}>
        <strong style={{ fontSize: 12 }}>Activity</strong>
        <div style={{ marginTop: 6 }}>
          <AgentCardActivity completedTasks={completedTasks} decisionEvents={decisionEvents} />
        </div>
      </div>
      {agent.activeTaskId && <AgentCardProgress agent={agent} plan={plan} />}
      {agent.lastError && <AgentCardError agent={agent} />}
      <AgentCardRecentOutput recentOutputs={recentOutputs} />
    </li>
  );
});

export default AgentCard;
