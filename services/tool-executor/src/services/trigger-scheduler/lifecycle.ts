import type { TriggerSchedulerOptions } from './types';
import type { PersistedTriggerRecord } from '../../adk/triggers';
import type { ScheduledTrigger } from '../../adk/trigger-schedule';
import type { ScheduledRunResult } from './types';
import { buildScheduledTriggers, dueTriggers } from '../../adk/trigger-schedule';
import { sweepApprovals } from './sweep';
import { sweepClarificationCheckpoints } from './sweep';
import { findBlockingApproval } from './blocking';
import { findBlockingCheckpoint } from './blocking';
import { fireSkill, fireMission, missionFireTime } from './fire';
import { persistLastFiredAt, recordHistory, buildLastFiredAtMap } from './persistence';
import { recordRunTrace } from '../RunTrace';
import logger from '../../utils/logger';
import type { TriggerRecordStore } from '../TriggerRecordStore';
import type { PendingApprovalStore } from '../PendingApprovalStore';
import type { ClarificationCheckpointStore } from '../ClarificationCheckpointStore';
import type { DynamicTriggerRecord } from '../../adk/triggers';

export interface TickContext {
  options: Required<Omit<TriggerSchedulerOptions, 'store' | 'approvals' | 'checkpoints'>> & {
    store: TriggerRecordStore;
    approvals: PendingApprovalStore;
    checkpoints: ClarificationCheckpointStore;
  };
  records: PersistedTriggerRecord[];
  lastFiredAt: Map<string, Date>;
  suppressed: Set<string>;
  history: ScheduledRunResult[];
  ticking: { value: boolean };
}

export async function refreshRecords(
  store: TriggerRecordStore,
): Promise<PersistedTriggerRecord[]> {
  return store.list();
}

export function initializeLastFiredAt(records: PersistedTriggerRecord[]): Map<string, Date> {
  return buildLastFiredAtMap(records);
}

export async function runTick(
  ctx: TickContext,
): Promise<ScheduledRunResult[]> {
  if (ctx.ticking.value) return [];
  ctx.ticking.value = true;
  try {
    const now = ctx.options.now();
    await sweepApprovals(ctx.options.approvals, now);
    await sweepClarificationCheckpoints(ctx.options.checkpoints, now);

    const dynamicRecords = ctx.records.filter(
      (record): record is DynamicTriggerRecord => record.recordType !== 'mission-schedule',
    );
    const { triggers, issues } = buildScheduledTriggers(
      buildBlueprintTriggers(ctx.options.getTools, ctx.options.getWorkflows),
      dynamicRecords,
    );

    for (const issue of issues) {
      if (issue.message.includes('cadence')) continue;
      logger.warn({ skillId: issue.skillId, key: issue.key }, issue.message);
    }

    const due = dueTriggers(triggers, now, ctx.lastFiredAt, ctx.options.catchUpWindowMs);
    const results: ScheduledRunResult[] = [];

    for (const trigger of due) {
      const blocking = await findBlockingApproval(trigger, ctx.options.approvals, now);
      if (blocking) {
        results.push({
          key: trigger.key,
          target: 'skill',
          skillId: trigger.skillId,
          assistantId: trigger.assistantId,
          firedAt: now.toISOString(),
          status: 'skipped',
          reason: `awaiting approval for execution ${blocking.executionId}`,
          executionId: blocking.executionId,
        });
        recordRunTrace({
          executionId: blocking.executionId,
          phase: 'schedule',
          event: 'schedule.skipped',
          reason: 'awaiting-approval',
          detail: { triggerKey: trigger.key, skillId: trigger.skillId },
        });
        ctx.lastFiredAt.set(trigger.key, now);
        const checkpointError = await persistLastFiredAt(trigger.key, now, ctx.records, ctx.options.store, ctx.options.now);
        if (checkpointError) results[results.length - 1]!.checkpointError = checkpointError;
        continue;
      }

      const blockingQuestion = await findBlockingCheckpoint(trigger, ctx.options.checkpoints, now);
      if (blockingQuestion) {
        results.push({
          key: trigger.key,
          target: 'skill',
          skillId: trigger.skillId,
          assistantId: trigger.assistantId,
          firedAt: now.toISOString(),
          status: 'skipped',
          reason: `awaiting user input for execution ${blockingQuestion.executionId}`,
          executionId: blockingQuestion.executionId,
        });
        recordRunTrace({
          executionId: blockingQuestion.executionId,
          phase: 'schedule',
          event: 'schedule.skipped',
          reason: 'awaiting-input',
          detail: { triggerKey: trigger.key, skillId: trigger.skillId },
        });
        ctx.lastFiredAt.set(trigger.key, now);
        const checkpointError = await persistLastFiredAt(trigger.key, now, ctx.records, ctx.options.store, ctx.options.now);
        if (checkpointError) results[results.length - 1]!.checkpointError = checkpointError;
        continue;
      }

      const result = await fireSkill(trigger, now, ctx.options.getTools, ctx.options.execute, ctx.records);
      results.push(result);
      ctx.lastFiredAt.set(trigger.key, now);
      const checkpointError = await persistLastFiredAt(trigger.key, now, ctx.records, ctx.options.store, ctx.options.now);
      if (checkpointError) result.checkpointError = checkpointError;
    }

    for (const record of ctx.records) {
      if (record.recordType !== 'mission-schedule' || !record.enabled) continue;
      const { parseCron } = await import('../../adk/cron');
      const schedule = parseCron(record.cron);
      if (!schedule.valid) {
        logger.warn({ scheduleId: record.id, error: schedule.error }, 'Mission schedule cannot be evaluated');
        continue;
      }
      const key = `mission:${record.id}`;
      const scheduledFor = missionFireTime(schedule, now, ctx.lastFiredAt.get(key), ctx.options.catchUpWindowMs);
      if (!scheduledFor) continue;

      const result = await fireMission(record, scheduledFor, now, ctx.options.runMission);
      results.push(result);
      if (result.status !== 'failed') {
        ctx.lastFiredAt.set(key, scheduledFor);
        const checkpointError = await persistLastFiredAt(key, scheduledFor, ctx.records, ctx.options.store, ctx.options.now);
        if (checkpointError) result.checkpointError = checkpointError;
      }
    }

    recordHistory(ctx.history, results);
    return results;
  } finally {
    ctx.ticking.value = false;
  }
}

function buildBlueprintTriggers(
  getTools: () => import('../../types').Tool[],
  getWorkflows: () => import('../../adk/workflow-common').AssistantWorkflow[],
): import('../../adk/trigger-schedule').BlueprintScheduleCandidate[] {
  const owners = new Map<string, string>();
  for (const workflow of getWorkflows()) {
    const assistantId = (workflow.assistant || '').trim().toLowerCase();
    for (const skill of workflow.skills ?? []) {
      if (!owners.has(skill.id)) owners.set(skill.id, assistantId);
    }
  }

  const candidates: import('../../adk/trigger-schedule').BlueprintScheduleCandidate[] = [];
  for (const tool of getTools()) {
    const assistantId = owners.get(tool.id);
    if (!assistantId) continue;
    const confirmBeforeSend = (tool as { confirmBeforeSend?: boolean }).confirmBeforeSend === true;
    for (const trigger of tool.triggers ?? []) {
      if (trigger.kind !== 'schedule') continue;
      candidates.push({
        skillId: tool.id,
        assistantId,
        confirmBeforeSend,
        cron: trigger.cron,
        ...(trigger.cadence ? { cadence: trigger.cadence } : {}),
        defaultInput: trigger.defaultInput ?? {},
        enabled: true,
      });
    }
  }
  return candidates;
}
