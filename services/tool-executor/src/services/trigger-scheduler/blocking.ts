import type { ScheduledTrigger } from '../../adk/trigger-schedule';
import type { PendingApprovalStore } from '../PendingApprovalStore';
import type { ClarificationCheckpointStore } from '../ClarificationCheckpointStore';
import { isExpired } from '../../adk/approvals';
import logger from '../../utils/logger';

export interface BlockingApproval {
  executionId: string;
}

export interface BlockingCheckpoint {
  executionId: string;
}

export async function findBlockingApproval(
  trigger: ScheduledTrigger,
  approvals: PendingApprovalStore,
  now: Date,
): Promise<BlockingApproval | undefined> {
  let pending;
  try {
    pending = (await approvals.list()).filter(
      (approval) => approval.status === 'pending' && approval.triggerKey === trigger.key,
    );
  } catch (err) {
    logger.warn(
      { key: trigger.key, err: err instanceof Error ? err.message : String(err) },
      'Could not read the approval queue; firing as usual',
    );
    return undefined;
  }
  const live = pending.find((approval) => !isExpired(approval, now));
  if (live) {
    return { executionId: live.executionId };
  }
  return undefined;
}

export async function findBlockingCheckpoint(
  trigger: ScheduledTrigger,
  checkpoints: ClarificationCheckpointStore,
  now: Date,
): Promise<BlockingCheckpoint | undefined> {
  let waiting;
  try {
    waiting = await checkpoints.list('waiting');
  } catch (err) {
    logger.warn(
      { key: trigger.key, err: err instanceof Error ? err.message : String(err) },
      'Could not read the checkpoint store; firing as usual',
    );
    return undefined;
  }
  const live = waiting.find(
    (checkpoint) => checkpoint.triggerKey === trigger.key && new Date(checkpoint.expiresAt) > now,
  );
  return live ? { executionId: live.executionId } : undefined;
}
