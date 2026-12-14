/**
 * Event types — shared type definitions for the ADK event system.
 */

export type EventKind = 'declared' | 'derived';

export type RunStatus = 'completed' | 'failed' | 'aborted';

export interface SkillEvent {
  id: string;
  kind: EventKind;
  status: RunStatus;
  assistantId: string;
  skillId: string;
  skillName: string;
  executionId?: string;
  workspaceId?: string;
  emittedAt: string;
  data?: unknown;
  error?: string;
  origin?: string;
  depth?: number;
}

export type WriteOperation = 'created' | 'updated' | 'deleted';

export interface StoreWrite {
  key: string;
  operation: WriteOperation;
  ok?: boolean;
  error?: string;
}

export interface EventOrigin {
  origin: string;
  depth: number;
}
