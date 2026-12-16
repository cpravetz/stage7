import { createElement, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { FeedEvent } from '../../../stores/feedStore';
import type { MissionDetail } from '../../../stores/missionsStore';
import type { MissionArtifact } from '../../../types/missionArtifact';

export function renderTextWithLinks(text: string) {
  const parts: ReactNode[] = [];
  const regex = /\[([^\]]+)\]\(([^)]+)\)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    parts.push(createElement(
      Link,
      {
        key: `link-${match.index}`,
        to: match[2],
        rel: 'noreferrer',
        style: { color: 'inherit', textDecoration: 'underline' },
      },
      match[1],
    ));
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts.length > 0 ? parts : text;
}

export interface Plan {
  summary?: string;
  estimatedDuration?: string;
  estimatedCost?: string;
  requiresClarification?: boolean;
  clarificationQuestions?: string[];
  artifacts?: unknown[];
  phases: PlanPhase[];
}

export interface PlanPhase {
  id: string;
  name: string;
  goal?: string;
  requiresApproval?: boolean;
  artifacts?: unknown[];
  tasks: PlanTask[];
}

export interface PlanTask {
  id: string;
  title: string;
  description?: string;
  agentRole?: string;
  status?: string;
  expectedArtifacts?: string[];
  artifacts?: unknown[];
}

export interface PhaseOutput {
  phaseId: string;
  name?: string;
  status?: string;
  tasks?: Array<{
    taskId: string;
    status: string;
    output?: string;
    artifacts?: unknown[];
  }>;
}

export type Tab = 'conversation' | 'timeline' | 'plan' | 'artifacts' | 'agents';
export type PendingInteraction = NonNullable<
  NonNullable<NonNullable<MissionDetail['output']>['outputs']>['pendingInteraction']
>;

export interface PendingApprovalInfo {
  phaseId: string;
  question: string;
  eventId: string;
}

export interface PendingPhaseApprovalState {
  ready: boolean;
  incompleteTasks: number;
  missingArtifacts: number;
}

export function secretKeysForInteraction(pending: PendingInteraction): string[] {
  const requestedKeys = pending.credentialRequest?.missingCredentials.map(({ key }) => key) || [];
  const taggedKeys = Array.from(
    pending.question?.matchAll(/\[secret:([a-z0-9_-]+)\]/gi) || [],
    (match) => match[1],
  ).filter((key): key is string => Boolean(key));
  return [...new Set([...requestedKeys, ...taggedKeys])];
}

export function secretLabelForInteraction(pending: PendingInteraction, key: string): string {
  return pending.credentialRequest?.missingCredentials.find((credential) => credential.key === key)?.label
    || key.replace(/[_-]/g, ' ');
}

export function displayInteractionQuestion(pending: PendingInteraction): string {
  let text = pending.question || '';
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).question === 'string') {
      text = (parsed as Record<string, unknown>).question as string;
    }
  } catch {
    // not JSON
  }
  const secret = text.match(/^\s*\[secret:([a-z0-9_-]+)\]\s*(.*)$/i);
  if (secret) text = secret[2] || text;
  text = text.replace(/<\/?(?:your_previous_reply|system_feedback|task)>/gi, ' ');
  text = text.replace(/__ASK_USER__:\s*/g, '');
  text = text.replace(/\{[\s\S]*?"question"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/gi, '$1');
  text = text.replace(/"\s*question"\s*:\s*"\.\.\."?/gi, '');
  text = text.replace(/\{[\s\S]*\.\.\.[\s\S]*\}/g, '');
  text = text.replace(/[{}]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) {
    if (pending.kind === 'user_input') {
      const missing = pending.credentialRequest?.missingCredentials?.map((c) => c.label || c.key).filter(Boolean);
      if (missing && missing.length > 0) {
        return `Please provide ${missing.join(', ')} for ${pending.credentialRequest?.toolName || 'this tool'} in the secure form below.`;
      }
      return 'The agent needs specific information to continue. Review the task details and provide the requested value or configuration.';
    }
    return pending.permission?.explanation || 'The agent is waiting for input.';
  }
  return text;
}

export function hasUsableInteractionQuestion(pending: PendingInteraction): boolean {
  const text = displayInteractionQuestion(pending).trim();
  if (!text) return false;
  return !/^(i need more information|please provide the missing value|provide the missing value|missing value)([.!]?|\\s.*)$/i.test(text);
}

export const STATUS_BADGE: Record<string, string> = {
  running: 'running',
  pausing: 'running',
  canceling: 'running',
  stopping: 'running',
  resuming: 'running',
  paused: 'paused',
  completed: 'completed',
  failed: 'failed',
  canceled: 'canceled',
  pending: 'pending',
  started: 'running',
  awaiting_review: 'review',
  incomplete: 'incomplete',
};

export function getMissionStatusLabel(status: string): string {
  switch (status) {
    case 'running': return 'Running';
    case 'pausing': return 'Pausing after current task';
    case 'canceling': return 'Stopping after current task';
    case 'stopping': return 'Stopping after current task';
    case 'resuming': return 'Resuming';
    case 'completed': return 'Completed';
    case 'failed': return 'Failed';
    case 'canceled': return 'Canceled';
    case 'awaiting_review': return 'Needs Review';
    case 'incomplete': return 'Incomplete';
    case 'paused': return 'Paused';
    default: return status.charAt(0).toUpperCase() + status.slice(1);
  }
}

export function getTaskStatus(
  task: PlanTask,
  phaseId: string,
  phaseOutputs: PhaseOutput[],
  events: FeedEvent[],
  missionStatus?: string,
): string | undefined {
  const taskEvents = events
    .filter((event) => event.metadata?.phaseId === phaseId
      && event.metadata?.taskId === task.id
      && ['task_started', 'task_completed', 'task_incomplete', 'task_failed'].includes(event.type))
    .sort((left, right) => left.timestamp - right.timestamp);
  const latestTaskEvent = taskEvents[taskEvents.length - 1];
  if (latestTaskEvent) {
    return latestTaskEvent.type === 'task_started'
      ? 'in_progress'
      : latestTaskEvent.type === 'task_failed' ? 'failed' : latestTaskEvent.type === 'task_incomplete' ? 'incomplete' : 'completed';
  }
  const outputStatus = phaseOutputs
    .find((phase) => phase.phaseId === phaseId)
    ?.tasks?.find((outputTask) => outputTask.taskId === task.id)?.status;
  if (missionStatus === 'running' && (task.status === 'in_progress' || task.status === 'running' || outputStatus === 'in_progress' || outputStatus === 'running')) {
    return 'in_progress';
  }
  return task.status || outputStatus;
}

export function derivePhaseStatus(phase: PlanPhase, phaseOutputs: PhaseOutput[], missionEvents: FeedEvent[], missionStatus?: string): string | undefined {
  const output = phaseOutputs.find((p) => p.phaseId === phase.id);
  if (output?.status) {
    if (output.status === 'completed') return 'completed';
    if (output.status === 'failed') return 'failed';
    if (output.status === 'in_progress' || output.status === 'running') return 'running';
  }
  const tasks = phase.tasks || [];
  if (tasks.length === 0) return output?.status;
  let hasFailed = false;
  let hasRunning = false;
  let allCompleted = true;
  for (const task of tasks) {
    const tstatus = getTaskStatus(task, phase.id, phaseOutputs, missionEvents, missionStatus);
    if (tstatus === 'failed') hasFailed = true;
    if (tstatus === 'in_progress' || tstatus === 'running') hasRunning = true;
    if (tstatus !== 'completed') allCompleted = false;
  }
  if (allCompleted && tasks.length > 0) return 'completed';
  if (hasFailed) return 'failed';
  if (hasRunning) return 'running';
  return output?.status;
}

export function iconForType(type: string): string {
  if (type.startsWith('task_')) return type === 'task_failed' ? '❌' : type === 'task_incomplete' ? '⚠️' : '✅';
  if (type.startsWith('phase_')) return '📦';
  if (type.startsWith('approval_')) return type === 'approval_approved' ? '✅' : type === 'approval_rejected' ? '❌' : '⏸️';
  if (type.startsWith('plan_') || type.startsWith('planner_')) return '🧭';
  if (type === 'tool') return '🔧';
  if (type === 'monologue') return '💭';
  if (type === 'user' || type === 'user_message' || type === 'user_input_resolved') return '🧑';
  if (type === 'question_asked') return '❓';
  if (type === 'permission_required') return '🔐';
  if (type === 'mission_completed') return '🏁';
  if (type === 'mission_failed') return '💥';
  if (type === 'mission_incomplete') return '⚠️';
  if (type === 'mission_needs_review') return '⏳';
  if (type === 'mission_started') return '🚀';
  return '📋';
}

export interface MissionArtifactItem extends MissionArtifact {
  id: string;
  name: string;
  kind: 'expected' | 'produced';
}

export function toMissionArtifactItem(
  value: unknown,
  kind: MissionArtifactItem['kind'],
  phaseId?: string,
  taskId?: string,
): MissionArtifactItem | null {
  if (typeof value === 'string') {
    if (value.toLowerCase() === 'system-action-receipts.json') return null;
    return {
      id: `${kind}-${phaseId || ''}-${taskId || ''}-${value}`,
      name: value,
      phaseId,
      taskId,
      kind,
      purpose: 'deliverable',
      isDeliverable: true,
    };
  }
  if (!value || typeof value !== 'object') return null;

  const artifact = value as Record<string, unknown>;
  const name = typeof artifact.name === 'string'
    ? artifact.name
    : typeof artifact.id === 'string'
      ? artifact.id
      : 'artifact';
  if (name.toLowerCase() === 'system-action-receipts.json') return null;
  const rawContent = artifact.content ?? artifact.text ?? artifact.body;
  const isBlocker = typeof rawContent === 'string'
    && /^\s*(?:\*\*)?Blocker(?:\*\*)?\s*:/i.test(rawContent);
  return {
    ...artifact,
    id: typeof artifact.id === 'string'
      ? artifact.id
      : `${kind}-${phaseId || ''}-${taskId || ''}-${name}`,
    name,
    phaseId: typeof artifact.phaseId === 'string' ? artifact.phaseId : phaseId,
    taskId: typeof artifact.taskId === 'string' ? artifact.taskId : taskId,
    kind,
    content: rawContent,
    ...(isBlocker && typeof artifact.status !== 'string' ? { status: 'blocked' } : {}),
  };
}

export function buildMissionArtifactItems(
  plan: Plan | null,
  phaseOutputs: PhaseOutput[],
  events: FeedEvent[],
  storedArtifacts: unknown[] = [],
): MissionArtifactItem[] {
  // Name-based identity: the same logical artifact (same name) is one card,
  // regardless of which source produced it. When multiple sources provide the
  // same-named artifact, the richest one (has content/url) wins. Expected
  // artifacts are tracked separately from produced ones.
  const produced = new Map<string, MissionArtifactItem>();
  const expected = new Map<string, MissionArtifactItem>();
  const add = (value: unknown, kind: MissionArtifactItem['kind'], phaseId?: string, taskId?: string) => {
    const item = toMissionArtifactItem(value, kind, phaseId, taskId);
    if (!item) return;
    const nameKey = item.name.toLocaleLowerCase();
    if (kind === 'expected') {
      const key = `${item.phaseId || ''}|${nameKey}`;
      const existing = expected.get(key);
      if (!existing) expected.set(key, item);
      return;
    }
    // For produced artifacts, name is the primary identity. Merge across
    // sources: prefer the entry that has actual content or a URL.
    const existing = produced.get(nameKey);
    if (!existing) {
      produced.set(nameKey, item);
      return;
    }
    const existingHasContent = Boolean(existing.content || existing.url);
    const newHasContent = Boolean(item.content || item.url);
    if (!existingHasContent && newHasContent) {
      // Preserve the earliest phaseId/taskId but take the richer content
      produced.set(nameKey, {
        ...item,
        phaseId: item.phaseId || existing.phaseId,
        taskId: item.taskId || existing.taskId,
      });
    } else if (existingHasContent && !newHasContent) {
      // Keep existing; enrich with phaseId/taskId if missing
      if ((!existing.phaseId && item.phaseId) || (!existing.taskId && item.taskId)) {
        produced.set(nameKey, {
          ...existing,
          phaseId: existing.phaseId || item.phaseId,
          taskId: existing.taskId || item.taskId,
        });
      }
    }
    // Both have content or both lack content — keep first (stable ordering)
  };

  for (const artifact of plan?.artifacts || []) add(artifact, 'produced');
  for (const phase of plan?.phases || []) {
    for (const artifact of phase.artifacts || []) add(artifact, 'produced', phase.id);
    for (const task of phase.tasks || []) {
      for (const expectedArtifact of task.expectedArtifacts || []) add(expectedArtifact, 'expected', phase.id, task.id);
      for (const artifact of task.artifacts || []) add(artifact, 'produced', phase.id, task.id);
    }
  }
  for (const artifact of storedArtifacts) {
    const item = toMissionArtifactItem(artifact, 'produced');
    if (item) add(artifact, 'produced', item.phaseId, item.taskId);
  }
  for (const phase of phaseOutputs) {
    for (const task of phase.tasks || []) {
      for (const artifact of task.artifacts || []) add(artifact, 'produced', phase.phaseId, task.taskId);
    }
  }
  for (const event of events) {
    if (event.type !== 'task_completed') continue;
    const rawArtifacts = event.metadata?.artifacts;
    if (!Array.isArray(rawArtifacts)) continue;
    for (const artifact of rawArtifacts) {
      add(
        artifact,
        'produced',
        typeof event.metadata?.phaseId === 'string' ? event.metadata.phaseId : undefined,
        typeof event.metadata?.taskId === 'string' ? event.metadata.taskId : undefined,
      );
    }
  }

  // Merge expected and produced: produced artifacts take precedence so each
  // name appears once in the list. Expected-only artifacts (declared but not
  // yet produced) remain so the UI can show what is still pending.
  const merged: MissionArtifactItem[] = [];
  const producedNames = new Set<string>();
  for (const item of produced.values()) {
    merged.push(item);
    producedNames.add(item.name.toLocaleLowerCase());
  }
  for (const item of expected.values()) {
    if (producedNames.has(item.name.toLocaleLowerCase())) continue;
    merged.push(item);
  }
  return merged;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  if (m < 60) return rs ? `${m}m ${rs}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}
