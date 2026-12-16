import { useEffect, useRef, useState } from 'react';
import { useFeedStore } from '../../../stores/feedStore';
import { fetchJSON } from '../../../utils/api';
import {
  computeSourceAgents,
  mergeApiAgents,
  extractAgents,
  agentsEqual,
  canonicalRole,
  displayAgentName,
  type AgentInfo,
  type Plan,
} from '../utils';

export function useAgentData(
  missionId: string,
  missionStatus: string | undefined,
  plan: Plan | null | undefined
): { agents: AgentInfo[]; loading: boolean; error: string | null; refreshAgent: () => Promise<void> } {
  const events = useFeedStore((state) => state.events);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const eventsRef = useRef(events);
  const agentsRef = useRef<AgentInfo[]>([]);
  const mountedRef = useRef(true);

  useEffect(() => {
    eventsRef.current = events;
  }, [events]);

  useEffect(() => {
    const newAgents = computeSourceAgents(eventsRef.current, plan, missionId, missionStatus);
    if (!agentsEqual(newAgents, agentsRef.current)) {
      agentsRef.current = newAgents;
      setAgents(newAgents);
    }
    setLoading(false);
  }, [events, missionId, missionStatus, plan]);

  useEffect(() => {
    void refreshAgent();
    return () => { mountedRef.current = false; };
  }, []);

  const refreshAgent = async () => {
    setError(null);
    setLoading(true);
    try {
      const data = await fetchJSON<unknown>(`/api/agent-runtime/missions/${encodeURIComponent(missionId)}/agents`);
      if (!mountedRef.current) return;
      const apiAgents = extractAgents(data).map((a) => ({
        id: `agent-${missionId}-${canonicalRole(a.role || a.agentRole || (a.metadata?.agentRole as string | undefined) || a.type || a.name || a.id)}`,
        name: displayAgentName(a.name, a.id),
        role: a.role || a.agentRole || (a.metadata?.agentRole as string | undefined) || a.type,
        status: a.status,
        lastError: a.lastError,
        activeTaskId: a.activeTaskId,
        progress: a.progress,
      }));
      const baseAgents = computeSourceAgents(eventsRef.current, plan, missionId, missionStatus);
      const refreshedAgents = mergeApiAgents(baseAgents, apiAgents, missionStatus);
      if (!agentsEqual(refreshedAgents, agentsRef.current)) {
        agentsRef.current = refreshedAgents;
        setAgents(refreshedAgents);
      }
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  return { agents, loading, error, refreshAgent };
}
