import { DEFAULT_AGENT_EXECUTION_POLICY, BRAIN_ROUTING_SESSION_CONTEXT_KEY } from '@stage7/shared';

export interface BrainAdapterRequest {
  prompt: string;
  systemPrompt: string;
  maxTokens: number;
  temperature: number;
  missionId?: string;
  routingSessionId?: string;
  attempt: number;
  userId?: string;
}

export interface BrainAdapter {
  complete(request: BrainAdapterRequest): Promise<string>;
}

export interface BrainAdapterContext {
  missionId: string;
  createdBy: string | undefined;
  getOrCreateAgent: (type: string, name: string) => Promise<string>;
  executePromptTask: (agentId: string, task: any) => Promise<{ output: string }>;
  DEFAULT_AGENT_EXECUTION_POLICY: typeof DEFAULT_AGENT_EXECUTION_POLICY;
  BRAIN_ROUTING_SESSION_CONTEXT_KEY: typeof BRAIN_ROUTING_SESSION_CONTEXT_KEY;
}

export function createBrainAdapter(context: BrainAdapterContext): BrainAdapter {
  return {
    complete: async (request: BrainAdapterRequest): Promise<string> => {
      const attributionUserId = request.userId ?? context.createdBy;
      const agentId = await context.getOrCreateAgent('brain', request.systemPrompt.slice(0, 200));
      const result = await context.executePromptTask(agentId, {
        taskId: `${context.missionId}:brain:${request.routingSessionId || 'default'}:attempt-${request.attempt}`,
        type: 'brain',
        prompt: request.prompt,
        phaseId: 'brain',
        context: {
          ...(request.routingSessionId ? { [context.BRAIN_ROUTING_SESSION_CONTEXT_KEY]: request.routingSessionId } : {}),
          ...(attributionUserId ? { userId: attributionUserId } : {}),
        },
        executionPolicy: {
          ...context.DEFAULT_AGENT_EXECUTION_POLICY,
          maxActions: 0,
          maxBrainCalls: 1,
          maxCompletionTokens: request.maxTokens,
          maxCompletionTokensPerCall: request.maxTokens,
          maxDelegations: 0,
        },
      });
      return result.output;
    },
  };
}
