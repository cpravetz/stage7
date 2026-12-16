import {
  reportBrainComplaint as reportComplaintToBrain,
  sanitizeAgentMessage,
} from '@stage7/shared';
import { getAgentIdForRole } from './agentManager';
import { resolveAgentIdentity } from './agentTypes';

export interface EmitMonologueParams {
  agentRole: string;
  thought: string;
  text?: string;
  taskId?: string;
  phaseId?: string;
  kind?: string;
  data?: Record<string, unknown>;
}

export interface MonologueEmitterContext {
  missionId: string;
  broadcast?: (event: {
    type: string;
    missionId: string;
    timestamp: number;
    data?: Record<string, unknown>;
  }) => Promise<void>;
  getAgentIdForRole?: (
    agentRole: string,
    agentCache?: Map<string, string>,
    missionId?: string,
  ) => string;
  resolveAgentIdentity?: (role: string) => {
    agentIdPrefix?: string;
    agentName: string;
    agentRole: string;
  };
  sanitizeAgentMessage?: (
    value: unknown,
    fallback?: string,
  ) => { text: string; suppressed?: boolean } | string;
  agentCache?: Map<string, string>;
}

export interface ReportBrainComplaintContext {
  missionId: string;
  reportComplaintToBrain?: (complaint: {
    requestId: string | undefined;
    reason: string;
    missionId: string;
  }) => Promise<void>;
}

/**
 * Emit an agent-attributed monologue/thought event so every control decision
 * (planning, directing, reviewing, recovering, completing) is visible in the
 * mission reasoning trace instead of being a silent orchestration decision.
 */
export async function emitMonologue(
  params: EmitMonologueParams,
  context: MonologueEmitterContext,
): Promise<void> {
  if (!context.broadcast) return;
  const resolveIdentity = context.resolveAgentIdentity ?? resolveAgentIdentity;
  const sanitize = context.sanitizeAgentMessage ?? sanitizeAgentMessage;
  const getAgentId = context.getAgentIdForRole ?? getAgentIdForRole;
  const identity = resolveIdentity(params.agentRole);
  const sanitized = sanitize(
    params.text || params.thought,
    `${identity.agentName} is working on the mission.`,
  );
  const text = typeof sanitized === 'string' ? sanitized : sanitized.text;
  await context.broadcast({
    type: 'monologue',
    missionId: context.missionId,
    timestamp: Date.now(),
    data: {
      agentId: getAgentId(
        params.agentRole,
        context.agentCache ?? new Map<string, string>(),
        context.missionId,
      ),
      agentName: identity.agentName,
      agentRole: identity.agentRole,
      ...(params.phaseId ? { phaseId: params.phaseId } : {}),
      ...(params.taskId ? { taskId: params.taskId } : {}),
      thought: params.thought,
      text,
      ...(params.kind ? { kind: params.kind } : {}),
      ...(params.data || {}),
    },
  });
}

export async function reportBrainComplaint(
  requestId: string | undefined,
  reason: string,
  context: ReportBrainComplaintContext,
): Promise<void> {
  const reportComplaint = context.reportComplaintToBrain ?? reportComplaintToBrain;
  await reportComplaint({ requestId, reason, missionId: context.missionId });
}
