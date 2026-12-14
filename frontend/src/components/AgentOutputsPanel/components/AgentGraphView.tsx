import { memo } from 'react';
import { AgentNetworkGraph } from '../../AgentNetworkGraph';
import AgentDetailStrip from './AgentDetailStrip';
import type { AgentInfo } from '../types';
import type { GraphNode, GraphEdge, GraphLayoutPoint } from '../../../utils/agentGraph';

interface AgentGraphViewProps {
  agents: AgentInfo[];
  eventsByAgent: Map<string, Array<{ type: string; source?: string; message: string; timestamp?: number; metadata?: Record<string, unknown>; id?: string }>>;
  graphNodes: GraphNode[];
  graphEdges: GraphEdge[];
  layout: Map<string, GraphLayoutPoint>;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string | null) => void;
}

const AgentGraphView = memo(function AgentGraphView({
  agents,
  eventsByAgent,
  graphNodes,
  graphEdges,
  layout,
  selectedNodeId,
  onSelectNode,
}: AgentGraphViewProps) {
  const selectedAgent = selectedNodeId ? agents.find((a) => a.id === selectedNodeId) : undefined;
  const selectedEvents = selectedAgent ? eventsByAgent.get(selectedAgent.id) || [] : [];

  return (
    <>
      <AgentNetworkGraph
        nodes={graphNodes}
        edges={graphEdges}
        layout={layout}
        selectedNodeId={selectedNodeId}
        onSelectNode={onSelectNode}
      />
      <AgentDetailStrip agent={selectedAgent} events={selectedEvents} />
    </>
  );
});

export default AgentGraphView;
