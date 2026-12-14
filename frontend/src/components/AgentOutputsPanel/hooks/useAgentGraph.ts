import { useMemo, useEffect } from 'react';
import { buildAgentGraph, layeredLayout, type GraphPlan } from '../../../utils/agentGraph';
import type { AgentInfo } from '../types';
import type { FeedEvent } from '../../../stores/feedStore';

export function useAgentGraph(
  agents: AgentInfo[],
  events: FeedEvent[],
  plan: GraphPlan | null | undefined,
  missionId: string,
  selectedNodeId: string | null,
  setSelectedNodeId: (id: string | null) => void
) {
  const graph = useMemo(
    () => buildAgentGraph(agents, events, plan as GraphPlan | null | undefined, missionId),
    [agents, events, plan, missionId]
  );
  const layout = useMemo(
    () => layeredLayout(graph.nodes, graph.edges),
    [graph.nodes, graph.edges]
  );

  useEffect(() => {
    if (selectedNodeId && !graph.nodes.some((node) => node.id === selectedNodeId)) {
      setSelectedNodeId(null);
    }
  }, [graph.nodes, selectedNodeId, setSelectedNodeId]);

  return { graph, layout };
}
