import type { PendingApprovalStore } from '../PendingApprovalStore';
import type { ClarificationCheckpointStore } from '../ClarificationCheckpointStore';
import { isExpired } from '../../adk/approvals';
import { recordRunTrace } from '../RunTrace';
import logger from '../../utils/logger';

export async function sweepApprovals(
  approvals: PendingApprovalStore,
  now: Date,
): Promise<void> {
  try {
    const pending = await approvals.list();
    for (const approval of pending) {
      if (approval.status !== 'pending' || !isExpired(approval, now)) continue;
      await approvals.resolve(approval.executionId, 'expired', {
        reason: `Expired at ${approval.expiresAt} before anyone approved it.`,
      });
      recordRunTrace({
        executionId: approval.executionId,
        phase: 'schedule',
        event: 'approval.expired',
        reason: 'expired-before-approval',
        detail: { toolId: approval.toolId, expiresAt: approval.expiresAt },
      });
      logger.info(
        { executionId: approval.executionId, toolId: approval.toolId, triggerKind: approval.triggerKind },
        'Pending approval expired',
      );
    }
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Approval expiry sweep failed');
  }
}

export async function sweepClarificationCheckpoints(
  checkpoints: ClarificationCheckpointStore,
  now: Date,
): Promise<void> {
  try {
    const waiting = await checkpoints.list('waiting');
    for (const checkpoint of waiting) {
      if (new Date(checkpoint.expiresAt) > now) continue;
      await checkpoints.resolve(checkpoint.executionId, 'expired', {
        answeredAt: now.toISOString(),
      });
      recordRunTrace({
        executionId: checkpoint.executionId,
        phase: 'schedule',
        event: 'clarification.expired',
        reason: 'expired-before-answer',
        detail: { toolId: checkpoint.toolId, expiresAt: checkpoint.expiresAt },
      });
      logger.info(
        { executionId: checkpoint.executionId, toolId: checkpoint.toolId },
        'Clarification checkpoint expired without an answer',
      );
    }
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Could not sweep clarification checkpoints',
    );
  }
}
