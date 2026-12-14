import { Plan } from '@stage7/shared';
import { MissionAgentRuntime, resolveAgentIdentity } from '../../agent/MissionAgentRuntime';
import type { MissionContext } from '../MissionOrchestrator';

export class MissionUserInterruptionError extends Error {
  constructor(readonly result: { plan: Plan; outputs: any; compensations: Array<{ phaseId: string; action: string }> }) {
    super('Mission is waiting for a user response');
    this.name = 'MissionUserInterruptionError';
  }
}

/**
 * Derive the broadcast agent identity for a task's planned role, consistent
 * with resolveAgentIdentity / getAgentIdForRole in MissionAgentRuntime and
 * with executeMissionTaskActivity attribution.
 */
export function agentIdentityForRole(agentRuntime: MissionAgentRuntime, role: string): { agentId: string; agentName: string; agentRole: string } {
  const identity = resolveAgentIdentity(role);
  return {
    agentId: agentRuntime.getAgentIdForRole(role),
    agentName: identity.agentName,
    agentRole: identity.agentRole,
  };
}

export function missionPromptWithMessages(ctx: Pick<MissionContext, 'prompt' | 'userMessages'>): string {
  const messages = ctx.userMessages || [];
  return messages.length
    ? `${ctx.prompt}\n\nSubsequent user messages (in order):\n${JSON.stringify(messages)}`
    : ctx.prompt;
}

/** First recorded output in a phase that reports an uncertain action outcome, if any. */
export function findUncertainAction(phaseOutput: { tasks: Array<{ status: string; output?: string }> }): string {
  return phaseOutput.tasks
    .filter((task) => task.status !== 'completed')
    .map((task) => task.output || '')
    .find((output) => /\buncertain\b|outcome.?unknown/i.test(output)) || '';
}
