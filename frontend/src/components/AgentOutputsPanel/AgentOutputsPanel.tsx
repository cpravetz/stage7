import { memo, useState, useEffect } from 'react';
import { useFeedStore } from '../../stores/feedStore';
import { useAgentData } from './hooks/useAgentData';
import { useAgentEvents } from './hooks/useAgentEvents';
import { useAgentGraph } from './hooks/useAgentGraph';
import AgentListView from './components/AgentListView';
import AgentGraphView from './components/AgentGraphView';
import type { AgentOutputsPanelProps, GraphView } from './types';

const AgentOutputsPanelComponent = ({ missionId, missionStatus, plan }: AgentOutputsPanelProps) => {
  const events = useFeedStore((state) => state.events);
  const [view, setView] = useState<GraphView>('list');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const { agents, loading, error, refreshAgent } = useAgentData(missionId, missionStatus, plan);
  const eventsByAgent = useAgentEvents(missionId, agents);
  const { graph, layout } = useAgentGraph(agents, events, plan, missionId, selectedNodeId, setSelectedNodeId);

  // Selection is transient: a new mission has no node to keep selected.
  useEffect(() => {
    setSelectedNodeId(null);
  }, [missionId]);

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
        <button onClick={refreshAgent} style={{ fontSize: 12 }}>Refresh</button>
      </div>
    </div>
  );

  return (
    <div className="agent-outputs-panel">
      {header}
      {error && <div className="error" role="alert">{error}</div>}
      {agents.length === 0 && <div className="muted">No agents recorded for this mission.</div>}
      {view === 'graph' && agents.length > 0 && (
        <AgentGraphView
          agents={agents}
          eventsByAgent={eventsByAgent}
          graphNodes={graph.nodes}
          graphEdges={graph.edges}
          layout={layout}
          selectedNodeId={selectedNodeId}
          onSelectNode={(nodeId) => setSelectedNodeId((current) => (current === nodeId ? null : nodeId))}
        />
      )}
      {view === 'list' && (
        <AgentListView agents={agents} eventsByAgent={eventsByAgent} plan={plan} />
      )}
    </div>
  );
};

const AgentOutputsPanel = memo(AgentOutputsPanelComponent);
export default AgentOutputsPanel;
