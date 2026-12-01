import { GRAPH_LAYER_HEIGHT, GRAPH_SVG_WIDTH, GRAPH_TOP_PAD, nodeStatusColor, type GraphEdge, type GraphLayoutPoint, type GraphNode } from '../utils/agentGraph';

/**
 * SVG renderer for the agent network graph (OD-17). Purely presentational:
 * nodes, edges, and positions arrive precomputed so websocket ticks that do
 * not change the graph cannot reshuffle the drawing.
 *
 * Edge grammar: solid thick = observed task dispatch, solid thin = observed
 * conversation, dashed = planned artifact dependency. Status is never
 * color-only — the status word renders under every node label.
 */

interface AgentNetworkGraphProps {
  nodes: GraphNode[];
  edges: GraphEdge[];
  layout: Map<string, GraphLayoutPoint>;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
}

const EDGE_STYLE: Record<GraphEdge['kind'], { stroke: string; strokeWidth: number; dashed: boolean; arrow: boolean }> = {
  task: { stroke: '#64748b', strokeWidth: 2, dashed: false, arrow: true },
  conversation: { stroke: '#94a3b8', strokeWidth: 1, dashed: false, arrow: false },
  'plan-dependency': { stroke: '#a78bfa', strokeWidth: 1.5, dashed: true, arrow: true },
};

const NODE_RADIUS = 16;

function edgeGeometry(from: GraphLayoutPoint, to: GraphLayoutPoint): { x1: number; y1: number; x2: number; y2: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.sqrt(dx * dx + dy * dy) || 1;
  // Trim the line to the node circles so arrows meet the ring, not its center.
  const trim = NODE_RADIUS + 2;
  return {
    x1: from.x + (dx / length) * trim,
    y1: from.y + (dy / length) * trim,
    x2: to.x - (dx / length) * (trim + 6),
    y2: to.y - (dy / length) * (trim + 6),
  };
}

export const AgentNetworkGraph = ({ nodes, edges, layout, selectedNodeId, onSelectNode }: AgentNetworkGraphProps) => {
  const maxLayer = nodes.reduce((max, node) => Math.max(max, layout.get(node.id)?.layer ?? 0), 0);
  const height = GRAPH_TOP_PAD + maxLayer * GRAPH_LAYER_HEIGHT + 52;

  return (
    <div data-testid="agent-network-graph">
      <svg
        role="img"
        aria-label="Agent network graph"
        viewBox={`0 0 ${GRAPH_SVG_WIDTH} ${height}`}
        style={{ width: '100%', maxWidth: GRAPH_SVG_WIDTH, display: 'block' }}
      >
        <defs>
          {Object.entries(EDGE_STYLE).filter(([, style]) => style.arrow).map(([kind, style]) => (
            <marker
              key={kind}
              id={`graph-arrow-${kind}`}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" fill={style.stroke} />
            </marker>
          ))}
        </defs>
        {edges.map((edge) => {
          const from = layout.get(edge.from);
          const to = layout.get(edge.to);
          if (!from || !to) return null;
          const style = EDGE_STYLE[edge.kind];
          const geometry = edgeGeometry(from, to);
          const midX = (geometry.x1 + geometry.x2) / 2;
          const midY = (geometry.y1 + geometry.y2) / 2;
          return (
            <g key={edge.id}>
              <line
                x1={geometry.x1}
                y1={geometry.y1}
                x2={geometry.x2}
                y2={geometry.y2}
                stroke={style.stroke}
                strokeWidth={style.strokeWidth}
                strokeDasharray={style.dashed ? '5 4' : undefined}
                markerEnd={style.arrow ? `url(#graph-arrow-${edge.kind})` : undefined}
              />
              {edge.kind === 'task' && edge.count > 1 && (
                <text x={midX} y={midY - 4} textAnchor="middle" fontSize={10} fill="#64748b">{edge.count}×</text>
              )}
            </g>
          );
        })}
        {nodes.map((node) => {
          const point = layout.get(node.id);
          if (!point) return null;
          // The operator is a person, not a mission agent: fixed dark ring.
          const strokeColor = node.kind === 'operator' ? '#0f172a' : nodeStatusColor(node.status);
          const selected = selectedNodeId === node.id;
          return (
            <g
              key={node.id}
              onClick={() => onSelectNode(node.id)}
              style={{ cursor: 'pointer' }}
              data-node-id={node.id}
            >
              <circle cx={point.x} cy={point.y} r={NODE_RADIUS + 8} fill="transparent" />
              <circle
                cx={point.x}
                cy={point.y}
                r={NODE_RADIUS}
                fill="#fff"
                stroke={strokeColor}
                strokeWidth={selected ? 3 : 2}
              />
              {selected && (
                <circle cx={point.x} cy={point.y} r={NODE_RADIUS + 4} fill="none" stroke={strokeColor} strokeWidth={1} />
              )}
              <text x={point.x} y={point.y + NODE_RADIUS + 14} textAnchor="middle" fontSize={12} fontWeight={600} fill="currentColor">
                {node.label}
              </text>
              {node.status && (
                <text x={point.x} y={point.y + NODE_RADIUS + 27} textAnchor="middle" fontSize={10} fill={strokeColor}>
                  {node.status}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <div style={{ display: 'flex', gap: 16, fontSize: 11, color: 'currentColor', opacity: 0.8, marginTop: 4 }} aria-label="Graph legend">
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <svg width={28} height={8} aria-hidden="true"><line x1={0} y1={4} x2={28} y2={4} stroke="#64748b" strokeWidth={2} /></svg>
          Observed (feed)
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <svg width={28} height={8} aria-hidden="true"><line x1={0} y1={4} x2={28} y2={4} stroke="#a78bfa" strokeWidth={1.5} strokeDasharray="5 4" /></svg>
          Planned artifact flow
        </span>
      </div>
    </div>
  );
};
