import { Collection } from 'mongodb';
import { AgentState, AgentExecutionCheckpoint } from '../../types';
import { MongoCollections } from './connection';
import { stripMongoId } from './serialization';
import { logger } from '@stage7/shared';

export async function saveAgentState(
  collections: MongoCollections,
  state: AgentState
): Promise<void> {
  const doc = { ...state, _id: state.agentId } as any;
  await collections.agents.replaceOne({ _id: state.agentId } as any, doc, { upsert: true });
  logger.debug({ agentId: state.agentId }, 'Agent state saved');
}

export async function getAgentState(
  collections: MongoCollections,
  agentId: string
): Promise<AgentState | undefined> {
  const result = await collections.agents.findOne({ agentId } as any);
  return result ? stripMongoId<AgentState>(result) : undefined;
}

export async function listAgentStates(
  collections: MongoCollections,
  tenantId?: string
): Promise<AgentState[]> {
  const query: Record<string, string> = tenantId ? { tenantId } : {};
  const results = await collections.agents.find(query).toArray();
  return results.map((r) => stripMongoId<AgentState>(r));
}

export async function saveExecutionCheckpoint(
  collections: MongoCollections,
  checkpoint: AgentExecutionCheckpoint
): Promise<void> {
  const id = `${checkpoint.agentId}:${checkpoint.taskId}`;
  const doc = { ...checkpoint, _id: id } as any;
  await collections.executionCheckpoints.replaceOne({ _id: id } as any, doc, { upsert: true });
  logger.debug({ agentId: checkpoint.agentId, taskId: checkpoint.taskId }, 'Execution checkpoint saved');
}

export async function getExecutionCheckpoint(
  collections: MongoCollections,
  agentId: string,
  taskId: string
): Promise<AgentExecutionCheckpoint | undefined> {
  const id = `${agentId}:${taskId}`;
  const result = await collections.executionCheckpoints.findOne({ _id: id } as any);
  return result ? stripMongoId<AgentExecutionCheckpoint>(result) : undefined;
}

export async function deleteExecutionCheckpoint(
  collections: MongoCollections,
  agentId: string,
  taskId: string
): Promise<void> {
  const id = `${agentId}:${taskId}`;
  await collections.executionCheckpoints.deleteOne({ _id: id } as any);
  logger.debug({ agentId, taskId }, 'Execution checkpoint deleted');
}
