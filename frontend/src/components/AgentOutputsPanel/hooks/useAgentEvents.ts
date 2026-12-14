import { useMemo } from 'react';
import { useFeedStore } from '../../../stores/feedStore';
import { inferAgentRole, canonicalRole, type AgentInfo } from '../utils';

export function useAgentEvents(
  missionId: string,
  _agents: AgentInfo[]
): Map<string, Array<{ type: string; source?: string; message: string; timestamp?: number; metadata?: Record<string, unknown>; id?: string }>> {
  const events = useFeedStore((state) => state.events);

  const eventsByAgent = useMemo(() => {
    const map = new Map<string, Array<{ type: string; source?: string; message: string; timestamp?: number; metadata?: Record<string, unknown>; id?: string }>>();
    for (const e of events.filter((ev) => ev.missionId === missionId)) {
      const role = inferAgentRole(e);
      const key = role
        ? `agent-${missionId}-${canonicalRole(role)}`
        : (e.metadata?.agentId as string | undefined) || e.source || 'unknown';
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(e);
    }
    for (const agentEvents of map.values()) {
      agentEvents.sort((left, right) => (left.timestamp || 0) - (right.timestamp || 0));
    }
    return map;
  }, [events, missionId]);

  return eventsByAgent;
}
