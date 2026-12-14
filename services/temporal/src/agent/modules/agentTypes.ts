import {
  AgentDefinition,
  AgentExecutionPolicy,
  AgentState,
  AgentToolPolicy,
  DEFAULT_AGENT_EXECUTION_POLICY,
  MissionArtifact,
  Plan,
  Phase,
  Task,
} from '@stage7/shared';
import { missionAgentRoleKey, missionAgentRoleLabel, MissionAgentRuntimeApiError } from '../AgentRuntimeConfig';
import type { MissionPendingInteraction } from '../../types/workflow';

/** Complexity values a task may declare (shared TaskSchema.estimatedComplexity). */
export const COMPLEXITY_VALUES = ['low', 'medium', 'high'] as const;
/** Model-selection criteria a task may declare (shared TaskSchema.selectionCriteria). */
export const CRITERIA_VALUES = ['cost', 'speed', 'accuracy', 'creativity'] as const;

export const MAX_SAFE_AGENT_TASK_RETRIES = 1;
export const MAX_TASK_SELECTION_ATTEMPTS = 3;
export const MAX_PHASE_REVIEW_ATTEMPTS = 3;
export const MAX_COMPLETION_REVIEW_ATTEMPTS = 3;
export const MAX_AGENT_TASK_WAIT_MS = 2 * 60 * 60 * 1_000;

/**
 * Resolves the Brain routing criterion for a task: an explicit
 * `selectionCriteria` always wins; otherwise `estimatedComplexity` maps to a
 * default (high → accuracy where measured success-rate weighting pays off,
 * medium/low → cost). Tasks from plans persisted before these fields existed
 * route as cost.
 */
export function resolveTaskOptimizeFor(task: Pick<Task, 'estimatedComplexity' | 'selectionCriteria'>): (typeof CRITERIA_VALUES)[number] {
  if (task.selectionCriteria && (CRITERIA_VALUES as readonly string[]).includes(task.selectionCriteria)) {
    return task.selectionCriteria;
  }
  return task.estimatedComplexity === 'high' ? 'accuracy' : 'cost';
}

/**
 * Stable agent identities used across all mission control activities.
 * Each role has a human-readable name, a stable agentId prefix, and a role key.
 */
export const MISSION_AGENT_ROLES = {
  planner: { agentIdPrefix: 'planner', agentName: 'Mission Planner', agentRole: 'planner' },
  'mission-director': { agentIdPrefix: 'mission-director', agentName: 'Mission Director', agentRole: 'mission-director' },
  'phase-reviewer': { agentIdPrefix: 'phase-reviewer', agentName: 'Phase Reviewer', agentRole: 'phase-reviewer' },
  'mission-evaluator': { agentIdPrefix: 'mission-evaluator', agentName: 'Mission Evaluator', agentRole: 'mission-evaluator' },
  executor: { agentIdPrefix: 'mission-executor', agentName: 'Mission Executor', agentRole: 'mission-executor' },
} as const;

export type MissionAgentRoleKey = keyof typeof MISSION_AGENT_ROLES;

export function resolveAgentIdentity(role: string): { agentIdPrefix: string; agentName: string; agentRole: string } {
  const key = missionAgentRoleKey(role);
  const known = MISSION_AGENT_ROLES[key as MissionAgentRoleKey]
    || Object.values(MISSION_AGENT_ROLES).find((entry) => missionAgentRoleKey(entry.agentRole) === key);
  if (known) return { ...known };
  return { agentIdPrefix: key, agentName: missionAgentRoleLabel(role), agentRole: key };
}

export interface MissionPhaseReview {
  satisfied: boolean;
  gaps: string[];
  followUpTask?: {
    title: string;
    description: string;
    agentRole: string;
    systemPrompt: string;
    expectedArtifacts: string[];
    requiredActions?: NonNullable<Task['requiredActions']>;
  };
}

export interface AppliedPhaseReview {
  plan: Plan;
  phase: Phase;
  satisfied: boolean;
  gaps: string[];
  amendment?: Task;
}

export interface MissionAgentConfig {
  missionId: string;
  tenantId: string;
  metadata?: Record<string, unknown>;
  broadcast?: (event: { type: string; missionId: string; timestamp: number; data?: any }) => Promise<void>;
  agentRuntimeUrl?: string;
}

export interface MissionAgentToolGrant extends AgentToolPolicy {
  tools?: string[];
}

export interface TaskExecutionResult {
  output: string;
  incompleteReason?: string;
  artifacts: MissionArtifact[];
  actionReceipts?: Array<{
    toolId: string;
    isError: boolean;
    content: string;
    outcome: 'success' | 'failure' | 'denied' | 'question_asked' | 'permission_required';
    actionKey?: string;
    executionId?: string;
    operation?: string;
    providerRequestId?: string;
    binding?: Record<string, unknown>;
    fallbackForToolId?: string;
    resolvedToolId?: string;
    reconciliation?: Record<string, unknown>;
    outcomeKnown?: boolean;
    [key: string]: unknown;
  }>;
  interruption?: Pick<MissionPendingInteraction, 'kind' | 'question' | 'credentialRequest' | 'requestId' | 'permission'>;
  tokensUsed: number;
  model?: string;
  provider?: string;
  requestId?: string;
  reasoning?: string;
  runMetrics?: {
    startedAtMs: number;
    completedAtMs?: number;
    wallMs?: number;
    brainCalls: number;
    toolCalls: number;
    delegations: number;
    retries: number;
    pauses: number;
    stalledTurns: number;
    uncertainEffects: number;
  };
}

export interface PromptTaskRequest {
  taskId: string;
  type: string;
  prompt: string;
  phaseId?: string;
  expectedArtifacts?: string[];
  requiredActions?: NonNullable<Task['requiredActions']>;
  requiresExternalAction?: boolean;
  context?: Record<string, unknown>;
  requireCompletedReceipt?: boolean;
  executionPolicy?: AgentExecutionPolicy;
  retryGuidance?: string;
}
