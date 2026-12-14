import { AgentDefinition, AgentState } from '@stage7/shared';
import type { AgentApi } from '../AgentApi';

export async function listAgents(context: { agentApi: AgentApi }): Promise<AgentDefinition[]> {
  const { agentApi } = context;
  return agentApi.listAgents();
}

export async function getAgentState(agentId: string, context: { agentApi: AgentApi }): Promise<AgentState | undefined> {
  const { agentApi } = context;
  return agentApi.getAgentState(agentId);
}

export async function stopAgent(agentId: string, context: { agentApi: AgentApi }): Promise<void> {
  const { agentApi } = context;
  return agentApi.stopAgent(agentId);
}

export async function stopAllAgents(context: { agentApi: AgentApi }): Promise<void> {
  const { agentApi } = context;
  return agentApi.stopAllAgents();
}
