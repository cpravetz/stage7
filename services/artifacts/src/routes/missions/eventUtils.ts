import { sanitizeAgentMessage } from '@stage7/shared';

export function isoDate(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date)) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export function sanitizeMissionEventForConversation(event: any): any {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return event;
  const type = typeof event.type === 'string' ? event.type : '';
  const conversationText = (value: unknown): unknown =>
    sanitizeAgentMessage(value, '').text;
  const sanitizeRecord = (value: Record<string, unknown>): Record<string, unknown> => {
    const next: Record<string, unknown> = { ...value };
    for (const key of ['message', 'content', 'text', 'reason', 'question', 'error'] as const) {
      if (typeof next[key] === 'string') next[key] = conversationText(next[key]);
    }
    if (Array.isArray(next.gaps)) {
      next.gaps = next.gaps
        .filter((gap): gap is string => typeof gap === 'string')
        .map(conversationText)
        .filter(Boolean);
    }
    return next;
  };
  if (type === 'monologue') {
    const data = event.data && typeof event.data === 'object' && !Array.isArray(event.data)
      ? event.data as Record<string, unknown>
      : {};
    if (typeof data.text === 'string') return { ...event, data: { ...data, text: conversationText(data.text) } };
    return event;
  }
  if (type === 'task_completed' || type === 'task_incomplete') {
    const data = event.data && typeof event.data === 'object' && !Array.isArray(event.data)
      ? event.data as Record<string, unknown>
      : {};
    const { output: _output, ...safeData } = data;
    return { ...event, data: sanitizeRecord(safeData) };
  }
  if (/^(?:agent_|question_|permission_|phase_plan_amended$|mission_(?:incomplete|needs_review|failed)$)/.test(type)) {
    return { ...event, data: sanitizeRecord(event.data && typeof event.data === 'object' && !Array.isArray(event.data)
      ? event.data as Record<string, unknown>
      : {}) };
  }
  return event;
}

export function deriveEventsFromMissionState(state: any): Array<{ type: string; timestamp: number; data: Record<string, unknown> }> {
  if (!state) return [];
  const events: Array<{ type: string; timestamp: number; data: Record<string, unknown> }> = [];
  const startedAt = state.startedAt ? new Date(state.startedAt).getTime() : Date.now();
  events.push({ type: 'mission_started', timestamp: startedAt, data: { prompt: state.input?.prompt } });
  const output = state.output;
  if (!output || typeof output !== 'object') return events;
  const phases = (output as { phases?: Array<{ phaseId: string; name?: string; status: string; tasks?: Array<{ taskId: string; status: string; output?: string }> }> }).phases || [];
  let cursor = startedAt;
  if (phases.length > 0) {
    for (const phase of phases) {
      cursor += 1000;
      events.push({ type: 'phase_started', timestamp: cursor, data: { phaseId: phase.phaseId, phaseName: phase.name } });
      for (const task of phase.tasks || []) {
        cursor += 500;
        events.push({
          type: task.status === 'failed' ? 'task_failed' : task.status === 'incomplete' ? 'task_incomplete' : task.status === 'completed' ? 'task_completed' : 'task_started',
          timestamp: cursor,
          data: { phaseId: phase.phaseId, taskId: task.taskId, output: task.output },
        });
      }
      cursor += 1000;
      events.push({ type: 'phase_completed', timestamp: cursor, data: { phaseId: phase.phaseId, phaseName: phase.name } });
    }
  } else {
    const plan = (output as { plan?: { phases?: Array<{ id: string; name?: string; tasks?: Array<{ id: string; title?: string; agentRole?: string }> }> } }).plan;
    if (plan?.phases) {
      for (const phase of plan.phases) {
        cursor += 1000;
        events.push({ type: 'phase_started', timestamp: cursor, data: { phaseId: phase.id, phaseName: phase.name } });
        for (const task of phase.tasks || []) {
          cursor += 500;
          events.push({
            type: 'task_completed',
            timestamp: cursor,
            data: { phaseId: phase.id, taskId: task.id, taskTitle: task.title, agentRole: task.agentRole },
          });
        }
        cursor += 1000;
        events.push({ type: 'phase_completed', timestamp: cursor, data: { phaseId: phase.id, phaseName: phase.name } });
      }
    }
  }
  if (state.status === 'completed') {
    cursor += 1000;
    events.push({ type: 'mission_completed', timestamp: cursor, data: {} });
  } else if (state.status === 'failed') {
    cursor += 1000;
    events.push({ type: 'mission_failed', timestamp: cursor, data: { error: state.error } });
  } else if (state.status === 'canceled') {
    cursor += 1000;
    events.push({ type: 'mission_failed', timestamp: cursor, data: { error: 'Mission canceled' } });
  } else if (state.status === 'incomplete') {
    cursor += 1000;
    const storedGaps = Array.isArray(state.output?.outputs?.gaps)
      ? state.output.outputs.gaps.filter(
          (gap: unknown): gap is string => typeof gap === 'string' && gap.trim().length > 0,
        )
      : [];
    events.push({
      type: 'mission_incomplete',
      timestamp: cursor,
      data: {
        error: state.error,
        reason: storedGaps.join('; ') || state.output?.outputs?.reason || 'Outputs did not satisfy the mission goal',
        ...(storedGaps.length > 0 ? { gaps: storedGaps } : {}),
      },
    });
  } else if (state.status === 'awaiting_review') {
    cursor += 1000;
    events.push({ type: 'mission_needs_review', timestamp: cursor, data: { reason: state.output?.outputs?.reason || 'Awaiting user review' } });
  }
  return events;
}
