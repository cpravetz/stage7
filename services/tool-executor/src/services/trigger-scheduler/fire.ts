import { createHash, randomUUID } from 'node:crypto';
import type { Tool, ToolExecution } from '../../types';
import type { AssistantWorkflow } from '../../adk/workflow-common';
import type { ScheduledTrigger } from '../../adk/trigger-schedule';
import type { MissionScheduleRecord, PersistedTriggerRecord } from '../../adk/triggers';
import { resolveRecordOwner, SYSTEM_TRIGGER_OWNER } from '../../adk/triggers';
import { ConfirmationRequiredError, CredentialRequiredError } from '../../types';
import { parseCron, type CronSchedule } from '../../adk/cron';
import { recordRunTrace } from '../RunTrace';
import logger from '../../utils/logger';
import { SCHEDULE_APPROVAL_TTL_MS } from './types';

export interface FireSkillResult {
  key: string;
  target: 'skill';
  skillId: string;
  assistantId: string;
  firedAt: string;
  status: 'completed' | 'failed' | 'confirmation-required' | 'pending-credentials' | 'skipped';
  executionId?: string;
  error?: string;
  checkpointError?: string;
  reason?: string;
}

export interface FireMissionResult {
  key: string;
  target: 'mission';
  scheduleId: string;
  missionId: string;
  assistantId: string;
  firedAt: string;
  scheduledFor: string;
  status: 'started' | 'failed';
  workflowId?: string;
  error?: string;
  checkpointError?: string;
}

export function getTriggerOwner(
  trigger: ScheduledTrigger,
  records: PersistedTriggerRecord[],
): string {
  if (trigger.source !== 'dynamic' || !trigger.recordId) return SYSTEM_TRIGGER_OWNER;
  const record = records.find((candidate) => candidate.id === trigger.recordId);
  return resolveRecordOwner(record?.owner);
}

export async function fireSkill(
  trigger: ScheduledTrigger,
  now: Date,
  getTools: () => Tool[],
  execute: (
    tool: Tool,
    input: Record<string, unknown>,
    opts: { assistantId: string; workspaceId?: string; context?: Record<string, unknown> },
  ) => Promise<ToolExecution | CredentialRequiredError>,
  records: PersistedTriggerRecord[],
): Promise<FireSkillResult> {
  const base: Omit<FireSkillResult, 'status'> = {
    key: trigger.key,
    target: 'skill',
    skillId: trigger.skillId,
    assistantId: trigger.assistantId,
    firedAt: now.toISOString(),
  };

  const tool = getTools().find((candidate) => candidate.id === trigger.skillId);
  if (!tool) {
    return { ...base, status: 'skipped', reason: 'skill is no longer registered' };
  }

  try {
    const result = await execute(tool, trigger.defaultInput, {
      assistantId: trigger.assistantId,
      context: {
        triggeredBy: 'schedule',
        triggerKey: trigger.key,
        cron: trigger.cron,
        userId: getTriggerOwner(trigger, records),
        ...(trigger.confirmBeforeSend ? { approvalTtlMs: SCHEDULE_APPROVAL_TTL_MS } : {}),
      },
    });

    if (result instanceof CredentialRequiredError) {
      return {
        ...base,
        status: 'pending-credentials',
        executionId: result.request.executionId,
        error: result.message,
      };
    }

    const executionId = result.executionId;
    if (result.status === 'failed') {
      return { ...base, status: 'failed', executionId, error: result.error ?? 'execution reported failed' };
    }
    return { ...base, status: 'completed', executionId };
  } catch (err) {
    if (err instanceof ConfirmationRequiredError) {
      logger.info(
        { skillId: trigger.skillId, key: trigger.key },
        'Scheduled run needs confirmation; queued for approval',
      );
      return { ...base, status: 'confirmation-required' };
    }
    const message = err instanceof Error ? err.message : String(err);
    logger.warn({ skillId: trigger.skillId, key: trigger.key, err: message }, 'Scheduled run failed');
    return { ...base, status: 'failed', error: message };
  }
}

export function missionFireTime(
  schedule: CronSchedule,
  now: Date,
  lastFiredAt: Date | undefined,
  catchUpWindowMs: number,
): Date | null {
  let occurrence = schedule.nextFireAfter(
    lastFiredAt ?? new Date(now.getTime() - catchUpWindowMs),
  );
  if (!occurrence || occurrence > now) return null;

  while (true) {
    const next = schedule.nextFireAfter(occurrence);
    if (!next || next > now) return occurrence;
    occurrence = next;
  }
}

export async function fireMission(
  record: MissionScheduleRecord,
  scheduledFor: Date,
  now: Date,
  runMission: (mission: {
    scheduleId: string;
    missionId: string;
    tenantId: string;
    assistantId: string;
    prompt: string;
    scheduledFor: string;
    userId: string;
    metadata?: Record<string, unknown>;
    contextChunks?: Array<{ content: string; tokens: number; priority: number }>;
  }) => Promise<{ workflowId: string }>,
): Promise<FireMissionResult> {
  const key = `mission:${record.id}`;
  const scheduledForIso = scheduledFor.toISOString();
  const occurrenceHash = createHash('sha256')
    .update(`${record.id}:${scheduledForIso}`)
    .digest('hex')
    .slice(0, 32);
  const missionId = `scheduled-${occurrenceHash}`;
  const base: Omit<FireMissionResult, 'status'> = {
    key,
    target: 'mission',
    scheduleId: record.id,
    missionId,
    assistantId: record.assistantId,
    firedAt: now.toISOString(),
    scheduledFor: scheduledForIso,
  };

  try {
    const { workflowId } = await runMission({
      scheduleId: record.id,
      missionId,
      tenantId: record.tenantId,
      assistantId: record.assistantId,
      prompt: record.prompt,
      scheduledFor: scheduledForIso,
      userId: resolveRecordOwner(record.owner),
      ...(record.metadata ? { metadata: record.metadata } : {}),
      ...(record.contextChunks ? { contextChunks: record.contextChunks } : {}),
    });
    return { ...base, status: 'started', workflowId };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ scheduleId: record.id, missionId, error: message }, 'Scheduled mission dispatch failed');
    return { ...base, status: 'failed', error: message };
  }
}
