export * from './modules/agentTypes';
export { applyPhaseReview } from './modules/phaseReview';
import { DEFAULT_AGENT_EXECUTION_POLICY } from '@stage7/shared';
import type { AgentExecutionPolicy } from '@stage7/shared';
import { MissionAgentRuntimeFacade } from './modules/MissionAgentRuntimeFacade';

export const MISSION_TASK_EXECUTION_POLICY: AgentExecutionPolicy = {
  ...DEFAULT_AGENT_EXECUTION_POLICY,
  maxBrainCalls: Number.MAX_SAFE_INTEGER,
  maxActions: 16,
  maxCompletionTokens: 49_152,
  maxCompletionTokensPerCall: 2_048,
  maxDelegations: 3,
};

export class MissionAgentRuntime extends MissionAgentRuntimeFacade {}
