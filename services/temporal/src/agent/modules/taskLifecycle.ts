import { logger } from '@stage7/shared';
import type { AgentApi } from '../AgentApi';

export async function markTaskCompleted(
  taskId: string,
  result: unknown,
  context: { taskAgentMap: Map<string, string>; agentApi: AgentApi; logger: any },
): Promise<void> {
  const { taskAgentMap, agentApi, logger: ctxLogger } = context;
  const log = ctxLogger ?? logger;
  try {
    const agentId = taskAgentMap.get(taskId);
    if (!agentId) {
      log.warn({ taskId }, 'No agent found for task, cannot mark completed');
      return;
    }
    await agentApi.api(
      agentApi.missionAgentPath(agentId, 'tasks', taskId, 'complete'),
      { method: 'POST', body: JSON.stringify({ result }) },
    );
  } catch (err) {
    log.warn({ taskId, err: err instanceof Error ? err.message : String(err) }, 'Failed to mark task completed in agent-runtime');
  }
}

export async function markTaskFailed(
  taskId: string,
  error: string,
  context: { taskAgentMap: Map<string, string>; agentApi: AgentApi; logger: any },
): Promise<void> {
  const { taskAgentMap, agentApi, logger: ctxLogger } = context;
  const log = ctxLogger ?? logger;
  try {
    const agentId = taskAgentMap.get(taskId);
    if (!agentId) {
      log.warn({ taskId }, 'No agent found for task, cannot mark failed');
      return;
    }
    await agentApi.api(
      agentApi.missionAgentPath(agentId, 'tasks', taskId, 'fail'),
      { method: 'POST', body: JSON.stringify({ error }) },
    );
  } catch (err) {
    log.warn({ taskId, err: err instanceof Error ? err.message : String(err) }, 'Failed to mark task failed in agent-runtime');
  }
}
