/**
 * Persistence for clarification checkpoints (OD-35 D6).
 *
 * A run that needs a human answer ends instead of blocking: the executor turns
 * its `awaiting-input` result into a checkpoint here, and an answer later
 * resumes the work. The store sits beside the PendingApprovalStore and follows
 * its local-mirror conventions — one JSON file per execution id, corrupt-tolerant
 * reads — because the same argument applies: the scheduled run at 09:00 and the
 * person who answers at 11:00 are not the same process, or even the same host.
 */

import fs from 'fs';
import path from 'path';
import logger from '../utils/logger';

const LOCAL_STORE_DIR =
  process.env.CHECKPOINT_STORE_DIR || '/tmp/stage7-checkpoints';

const SAFE_ID = /^[A-Za-z0-9._:-]{1,200}$/;

export type ClarificationCheckpointStatus =
  | 'waiting'
  | 'answered'
  | 'expired'
  | 'cancelled';

export interface ClarificationCheckpoint {
  executionId: string;
  toolId: string;
  toolName: string;
  status: ClarificationCheckpointStatus;
  /** The question the run paused on. */
  question: string;
  /** Where the resumed run's answer lands in the re-dispatched input. */
  inputField: string;
  /** The paused run's input, replayed verbatim on resume plus the answer. */
  input: Record<string, unknown>;
  workspaceId?: string;
  assistantId?: string;
  /** Trigger key, so a schedule can suppress re-fire while the question is open. */
  triggerKey?: string;
  createdAt: string;
  expiresAt: string;
  answeredAt?: string;
  answeredBy?: string;
  answer?: unknown;
  resumedExecutionId?: string;
}

function resolveLocal(executionId: string): string | null {
  if (!SAFE_ID.test(executionId) || executionId.startsWith('.')) return null;
  const root = path.resolve(LOCAL_STORE_DIR);
  const resolved = path.resolve(path.join(LOCAL_STORE_DIR, `${executionId}.json`));
  return resolved.startsWith(root + path.sep) ? resolved : null;
}

function isCheckpoint(value: unknown): value is ClarificationCheckpoint {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.executionId === 'string' &&
    typeof record.toolId === 'string' &&
    typeof record.status === 'string' &&
    typeof record.question === 'string' &&
    typeof record.createdAt === 'string' &&
    typeof record.expiresAt === 'string'
  );
}

export class ClarificationCheckpointStore {
  private localPath(executionId: string): string | null {
    return resolveLocal(executionId);
  }

  async save(checkpoint: ClarificationCheckpoint): Promise<void> {
    const target = this.localPath(checkpoint.executionId);
    if (!target) {
      logger.warn({ executionId: checkpoint.executionId }, 'Checkpoint id not storable; checkpoint kept in memory only');
      return;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(checkpoint, null, 2), 'utf8');
  }

  async get(executionId: string): Promise<ClarificationCheckpoint | undefined> {
    const target = this.localPath(executionId);
    if (!target || !fs.existsSync(target)) return undefined;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(target, 'utf8'));
      return isCheckpoint(parsed) ? parsed : undefined;
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err), target }, 'Checkpoint unreadable');
      return undefined;
    }
  }

  async list(status?: ClarificationCheckpointStatus): Promise<ClarificationCheckpoint[]> {
    let files: string[];
    try {
      fs.mkdirSync(LOCAL_STORE_DIR, { recursive: true });
      files = fs.readdirSync(LOCAL_STORE_DIR).filter((f) => f.endsWith('.json'));
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Checkpoint store unreadable');
      return [];
    }
    const loaded: ClarificationCheckpoint[] = [];
    for (const file of files) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(path.join(LOCAL_STORE_DIR, file), 'utf8'));
        if (isCheckpoint(parsed)) loaded.push(parsed);
      } catch {
        // A corrupt file is skipped, not fatal — same tolerance as the approval store.
      }
    }
    return status ? loaded.filter((c) => c.status === status) : loaded;
  }

  /** Terminal transition for a checkpoint: answered, expired, or cancelled. */
  async resolve(
    executionId: string,
    status: Exclude<ClarificationCheckpointStatus, 'waiting'>,
    patch: Partial<Pick<ClarificationCheckpoint, 'answer' | 'answeredBy' | 'answeredAt' | 'resumedExecutionId'>> = {},
  ): Promise<ClarificationCheckpoint | undefined> {
    const existing = await this.get(executionId);
    if (!existing || existing.status !== 'waiting') return undefined;
    const resolved: ClarificationCheckpoint = {
      ...existing,
      status,
      ...patch,
    };
    await this.save(resolved);
    return resolved;
  }
}

export const clarificationCheckpointStore = new ClarificationCheckpointStore();

/** The default window a question stays actionable before it expires. */
export const DEFAULT_CHECKPOINT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
