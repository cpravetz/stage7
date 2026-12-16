import { sanitizeAgentMessage } from '../utils/missionEvents';
import { deriveFeedMessage } from './feedMessage';

const AGENT_AUTHORED_TYPES = new Set([
  'assistant',
  'agent_delegation',
  'agent_acknowledgement',
  'agent_response',
  'agent_error',
  'task_completed',
  'task_incomplete',
  'task_failed',
]);

function isOrchestratorType(type: string): boolean {
  return (
    type.startsWith('mission_') ||
    type.startsWith('phase_') ||
    type.startsWith('task_') ||
    type.startsWith('planner_') ||
    type.startsWith('plan_') ||
    type === 'brain_error'
  );
}

export function resolveFeedSource(
  raw: Record<string, unknown>,
  data: Record<string, unknown>,
  missionId: string | undefined,
  type: string,
): string {
  let source = (raw.source as string) || 'mission';
  if (!raw.source) {
    const agentRole = data.agentRole as string;
    const assistantId = data.assistantId as string;
    if (agentRole || assistantId) {
      source = agentRole || assistantId;
    } else if (missionId) {
      source = `mission:${missionId}`;
    } else if (isOrchestratorType(type)) {
      source = 'orchestrator';
    }
  }
  return source;
}

export function resolveFeedMessage(
  raw: Record<string, unknown>,
  type: string,
  data: Record<string, unknown>,
): string {
  const message = (raw.message as string) || '';
  return message || deriveFeedMessage(type, data, raw);
}

export function sanitizeFeedMessage(message: string, type: string): string {
  if (!AGENT_AUTHORED_TYPES.has(type)) return message;
  return sanitizeAgentMessage(
    message,
    type === 'agent_error'
      ? 'An Agent reported an error.'
      : type.startsWith('task_')
        ? 'An Agent completed a task step.'
        : 'An Agent responded.',
  ).text;
}

export function buildNormalizedMeta(
  data: Record<string, unknown>,
  type: string,
): Record<string, unknown> {
  const normalizedMeta: Record<string, unknown> =
    data && Object.keys(data).length ? { ...data } : {};
  const nested = normalizedMeta.data as Record<string, unknown> | undefined;
  if (typeof normalizedMeta.thought !== 'string' && nested && typeof nested.thought === 'string') normalizedMeta.thought = nested.thought;
  if (typeof normalizedMeta.reason !== 'string' && nested && typeof nested.reason === 'string') normalizedMeta.reason = nested.reason;
  if (typeof normalizedMeta.text !== 'string' && nested && typeof nested.text === 'string') normalizedMeta.text = nested.text;
  if (type === 'planner_progress' && typeof normalizedMeta.thought !== 'string' && typeof normalizedMeta.reason === 'string') {
    normalizedMeta.thought = normalizedMeta.reason;
  }
  return normalizedMeta;
}
