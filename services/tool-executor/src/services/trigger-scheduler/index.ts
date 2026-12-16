import { createHash, randomUUID } from 'node:crypto';
import {
  buildScheduledTriggers,
  dueTriggers,
  scheduleStatus,
  type BlueprintScheduleCandidate,
  type ScheduledTrigger,
  type ScheduleIssue,
  type ScheduleStatus,
} from '../../adk/trigger-schedule';
import { parseCron, type CronSchedule } from '../../adk/cron';
import {
  createDynamicTriggerRecord,
  resolveRecordOwner,
  SYSTEM_TRIGGER_OWNER,
  type DynamicTriggerRecord,
  type MissionScheduleRecord,
  type PersistedTriggerRecord,
} from '../../adk/triggers';
import type { AssistantWorkflow } from '../../adk/workflow-common';
import type { Tool, ToolExecution } from '../../types';
import logger from '../../utils/logger';
import { CredentialRequiredError, ConfirmationRequiredError } from '../../types';
import { createInMemoryTriggerRecordStore, type TriggerRecordStore } from '../TriggerRecordStore';
import { isExpired } from '../../adk/approvals';
import { MAX_EVENT_LOOP_DEPTH } from '../../adk/events';
import { pendingApprovalStore as defaultPendingApprovalStore, type PendingApprovalStore } from '../PendingApprovalStore';
import { clarificationCheckpointStore, type ClarificationCheckpointStore } from '../ClarificationCheckpointStore';
import { recordRunTrace } from '../RunTrace';

import {
  DEFAULT_POLL_INTERVAL_MS,
  SCHEDULE_APPROVAL_TTL_MS,
  type ScheduledRunStatus,
  type ScheduledRunResult,
  type MissionScheduleDispatch,
  type TriggerSchedulerOptions,
} from './types';
import { buildBlueprintTriggers } from './blueprint';
import { findBlockingApproval } from './blocking';
import { findBlockingCheckpoint } from './blocking';
import { sweepApprovals } from './sweep';
import { sweepClarificationCheckpoints } from './sweep';
import { fireSkill, fireMission, missionFireTime, getTriggerOwner } from './fire';
import { persistLastFiredAt, recordHistory, buildLastFiredAtMap, initializeLastFiredAt } from './persistence';
import { runTick, refreshRecords, type TickContext } from './lifecycle';

export {
  type ScheduledRunStatus,
  type ScheduledRunResult,
  type MissionScheduleDispatch,
  type TriggerSchedulerOptions,
  DEFAULT_POLL_INTERVAL_MS,
  SCHEDULE_APPROVAL_TTL_MS,
};

export class TriggerScheduler {
  private readonly suppressed = new Set<string>();
  private readonly options: Required<Omit<TriggerSchedulerOptions, 'store' | 'approvals' | 'checkpoints'>> & {
    store: TriggerRecordStore;
    approvals: PendingApprovalStore;
    checkpoints: ClarificationCheckpointStore;
  };
  private records: PersistedTriggerRecord[] = [];
  private readonly lastFiredAt = new Map<string, Date>();
  private timer: NodeJS.Timeout | null = null;
  private readonly ticking = { value: false };
  private readonly history: ScheduledRunResult[] = [];

  constructor(options: TriggerSchedulerOptions) {
    this.options = {
      getTools: options.getTools,
      getWorkflows: options.getWorkflows,
      execute: options.execute,
      runMission: options.runMission ?? (async () => {
        throw new Error('Mission scheduling is not connected to the Temporal service');
      }),
      store: options.store ?? createInMemoryTriggerRecordStore(),
      approvals: options.approvals ?? defaultPendingApprovalStore,
      checkpoints: options.checkpoints ?? clarificationCheckpointStore,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      catchUpWindowMs: options.catchUpWindowMs ?? 15 * 60 * 1000,
      now: options.now ?? (() => new Date()),
    };
  }

  /** Load persisted adaptations and rebuild the plan. Safe to call repeatedly. */
  async refresh(): Promise<void> {
    this.records = await refreshRecords(this.options.store);
    this.lastFiredAt.clear();
    const initialLastFiredAt = initializeLastFiredAt(this.records);
    for (const [key, value] of initialLastFiredAt) {
      this.lastFiredAt.set(key, value);
    }
  }

  private plan(): { triggers: ScheduledTrigger[]; issues: ScheduleIssue[] } {
    const dynamicRecords = this.records.filter(
      (record): record is DynamicTriggerRecord => record.recordType !== 'mission-schedule',
    );
    return buildScheduledTriggers(buildBlueprintTriggers(this.options.getTools, this.options.getWorkflows), dynamicRecords);
  }

  list(): { schedules: ScheduleStatus[]; issues: ScheduleIssue[] } {
    const { triggers, issues } = this.plan();
    return {
      schedules: scheduleStatus(triggers, this.options.now(), this.lastFiredAt),
      issues,
    };
  }

  listMissionSchedules(): {
    schedules: Array<Omit<MissionScheduleRecord, 'lastFiredAt'> & {
      key: string;
      nextFireAt: string | null;
      lastFiredAt: string | null;
      overdue: boolean;
    }>;
    issues: ScheduleIssue[];
  } {
    const now = this.options.now();
    const schedules: Array<Omit<MissionScheduleRecord, 'lastFiredAt'> & {
      key: string;
      nextFireAt: string | null;
      lastFiredAt: string | null;
      overdue: boolean;
    }> = [];
    const issues: ScheduleIssue[] = [];

    for (const record of this.records) {
      if (record.recordType !== 'mission-schedule') continue;
      const key = `mission:${record.id}`;
      const schedule = parseCron(record.cron);
      if (!schedule.valid) {
        issues.push({ key, skillId: record.id, message: schedule.error ?? 'invalid mission schedule cron' });
        continue;
      }
      const last = this.lastFiredAt.get(key);
      schedules.push({
        ...record,
        key,
        lastFiredAt: last?.toISOString() ?? record.lastFiredAt ?? null,
        nextFireAt: record.enabled ? schedule.nextFireAfter(last ?? now)?.toISOString() ?? null : null,
        overdue: record.enabled && missionFireTime(schedule, now, last, this.options.catchUpWindowMs) !== null,
      });
    }
    return { schedules, issues };
  }

  async scheduleSkill(input: {
    skillId: string;
    assistantId: string;
    cron: string;
    skillInput?: Record<string, unknown>;
    origin?: string;
    owner?: string;
    id?: string;
  }): Promise<DynamicTriggerRecord> {
    const tools = this.options.getTools();
    const tool = tools.find((candidate) => candidate.id === input.skillId);
    if (!tool) throw new Error(`Unknown skill: ${input.skillId}`);

    const confirmBeforeSend = (tool as { confirmBeforeSend?: boolean }).confirmBeforeSend === true;
    const record = createDynamicTriggerRecord({
      id: input.id ?? `trigger-${randomUUID()}`,
      skillId: input.skillId,
      assistantId: input.assistantId,
      kind: { kind: 'schedule', cron: input.cron },
      input: input.skillInput ?? {},
      confirmBeforeSend,
      ...(input.origin ? { origin: input.origin } : {}),
      owner: input.owner,
      now: this.options.now(),
    });

    await this.options.store.save(record);
    await this.refresh();
    return record;
  }

  async scheduleMission(input: {
    id?: string;
    tenantId: string;
    assistantId: string;
    prompt: string;
    cron: string;
    metadata?: Record<string, unknown>;
    contextChunks?: Array<{ content: string; tokens: number; priority: number }>;
    origin?: string;
    owner?: string;
  }): Promise<MissionScheduleRecord> {
    if (!input.tenantId.trim()) throw new Error('tenantId is required for a mission schedule');
    if (!input.assistantId.trim()) throw new Error('assistantId is required for a mission schedule');
    if (!input.prompt.trim()) throw new Error('prompt is required for a mission schedule');
    const parsed = parseCron(input.cron);
    if (!parsed.valid) throw new Error(`Invalid mission schedule cron: ${parsed.error ?? input.cron}`);

    const now = this.options.now().toISOString();
    const id = input.id ?? `mission-schedule-${randomUUID()}`;
    if (!/^mission-schedule-[A-Za-z0-9._-]{1,96}$/.test(id)) {
      throw new Error('Mission schedule id must use the mission-schedule-prefix and a safe identifier');
    }
    const record: MissionScheduleRecord = {
      recordType: 'mission-schedule',
      id,
      tenantId: input.tenantId,
      assistantId: input.assistantId,
      prompt: input.prompt,
      cron: parsed.expression,
      enabled: true,
      createdAt: now,
      updatedAt: now,
      owner: resolveRecordOwner(input.owner),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      ...(input.contextChunks ? { contextChunks: input.contextChunks } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
    };

    await this.options.store.save(record);
    await this.refresh();
    return record;
  }

  async listRecords(): Promise<PersistedTriggerRecord[]> {
    return this.options.store.list();
  }

  /** Pause an adaptation without losing its configuration. */
  async setRecordEnabled(recordId: string, enabled: boolean): Promise<PersistedTriggerRecord | null> {
    const record = await this.options.store.get(recordId);
    if (!record) return null;
    const updated: PersistedTriggerRecord = { ...record, enabled, updatedAt: this.options.now().toISOString() };
    await this.options.store.save(updated);
    await this.refresh();
    return updated;
  }

  async deleteRecord(recordId: string): Promise<boolean> {
    const removed = await this.options.store.remove(recordId);
    if (removed) await this.refresh();
    return removed;
  }

  /** Run every due trigger once. Returns what happened, including what did not. */
  async tick(): Promise<ScheduledRunResult[]> {
    const ctx: TickContext = {
      options: this.options,
      records: this.records,
      lastFiredAt: this.lastFiredAt,
      suppressed: this.suppressed,
      history: this.history,
      ticking: this.ticking,
    };
    return runTick(ctx);
  }

  /** Recent scheduled runs, newest first. Diagnostics only. */
  recentRuns(limit = 50): ScheduledRunResult[] {
    return this.history.slice(0, limit);
  }

  start(): void {
    if (this.timer) return;
    void this.tick().catch((err) => {
      logger.error({ err: err instanceof Error ? err.message : String(err) }, 'Initial scheduler tick failed');
    });
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        logger.error({ err: err instanceof Error ? err.message : String(err) }, 'Scheduler tick threw');
      });
    }, this.options.pollIntervalMs);
    this.timer.unref?.();
    logger.info(
      { pollIntervalMs: this.options.pollIntervalMs },
      'Trigger scheduler started',
    );
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    logger.info('Trigger scheduler stopped');
  }

  isRunning(): boolean {
    return this.timer !== null;
  }
}
