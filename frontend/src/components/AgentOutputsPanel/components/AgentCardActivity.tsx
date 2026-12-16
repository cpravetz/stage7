import { Fragment } from 'react';
import {
  dedupeDecisions,
  getCompletedLabel,
  getDecisionThought,
  type AgentCardEvent,
} from './agentCardHelpers';

interface AgentCardActivityProps {
  completedTasks: Array<{ event: AgentCardEvent; title: string }>;
  decisionEvents: AgentCardEvent[];
}

export function AgentCardActivity({ completedTasks, decisionEvents }: AgentCardActivityProps) {
  if (completedTasks.length === 0 && decisionEvents.length === 0) {
    return <div className="muted" style={{ fontSize: 12 }}>No recorded activities yet</div>;
  }
  const decisionElements = dedupeDecisions(decisionEvents).map((event, idx) => {
    const eventId = (event as { id?: string }).id || String(event.timestamp || idx);
    return (
      <div key={`decision-${eventId}-${idx}`} className="muted" style={{ fontSize: 12, marginBottom: 8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        <span style={{ marginRight: 6 }}>[{new Date(event.timestamp || Date.now()).toLocaleTimeString()}]</span>
        <span>{getDecisionThought(event)}</span>
      </div>
    );
  });
  return (
    <Fragment>
      {completedTasks.map(({ event, title }, idx) => (
        <div key={`task-${event.timestamp}-${idx}-${title}`} className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
          <span style={{ marginRight: 6 }}>[{new Date(event.timestamp || Date.now()).toLocaleTimeString()}]</span>
          <span>{getCompletedLabel(event.type)}: {title}</span>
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
}
