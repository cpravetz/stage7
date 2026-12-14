import type { Tool, ToolExecution } from '../../types';
import type { AssistantWorkflow } from '../../adk/workflow-common';
import type { PendingApprovalStore } from '../PendingApprovalStore';
import type { ClarificationCheckpointStore } from '../ClarificationCheckpointStore';
import type { TriggerRecordStore } from '../TriggerRecordStore';

export type ScheduledRunStatus =
  | 'started'
  | 'completed'
  | 'failed'
  | 'confirmation-required'
  | 'pending-credentials'
  | 'skipped';

export interface ScheduledRunResult {
  key: string;
  target?: 'skill' | 'mission';
  skillId?: string;
  scheduleId?: string;
  missionId?: string;
  assistantId?: string;
  status: ScheduledRunStatus;
  firedAt: string;
  scheduledFor?: string;
  executionId?: string;
  workflowId?: string;
  checkpointError?: string;
  reason?: string;
  error?: string;
}

export interface MissionScheduleDispatch {
  scheduleId: string;
  missionId: string;
  tenantId: string;
  assistantId: string;
  prompt: string;
  scheduledFor: string;
  userId: string;
  metadata?: Record<string, unknown>;
  contextChunks?: Array<{ content: string; tokens: number; priority: number }>;
}

export interface TriggerSchedulerOptions {
  getTools: () => Tool[];
  getWorkflows: () => AssistantWorkflow[];
  execute: (
    tool: Tool,
    input: Record<string, unknown>,
    opts: { assistantId: string; workspaceId?: string; context?: Record<string, unknown> },
  ) => Promise<ToolExecution | CredentialRequiredError>;
  runMission?: (mission: MissionScheduleDispatch) => Promise<{ workflowId: string }>;
  store?: TriggerRecordStore;
  approvals?: PendingApprovalStore;
  checkpoints?: ClarificationCheckpointStore;
  pollIntervalMs?: number;
  catchUpWindowMs?: number;
  now?: () => Date;
}

import { CredentialRequiredError } from '../../types';

export { CredentialRequiredError };

export const DEFAULT_POLL_INTERVAL_MS = 60_000;

export const SCHEDULE_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
