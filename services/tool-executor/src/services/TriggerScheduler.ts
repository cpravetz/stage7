/**
 * The shared schedule runner for Assistant Skills and persisted mission jobs.
 * Skill schedules execute through ToolExecutor; mission schedules dispatch to
 * Stage7's built-in Temporal HTTP API. Both use the same cron parser, tick,
 * persistence contract, and status/history surface.
 *
 * Design constraints worth keeping if this is ever changed:
 *
 * - **The scheduler does not confirm anything.** A scheduled run calls the same
 *   executor entry point a user does, without `confirmation: true`. A gated Skill
 *   therefore stops with `confirmation-required` and leaves a `draft` approval
 *   on its workspace, exactly as a user-initiated run would. That is the point
 *   of `createDynamicTriggerRecord` capturing the approval flag: a cron schedule
 *   is not a standing authorisation, and treating it as one is the failure this
 *   design exists to prevent.
 * - **One timer, not one loop per trigger.** The watch scheduler started an
 *   endless loop per watch, so N watches meant N sleepers and one bad document
 *   could not be cancelled without reaching into the loop. Here the plan is
 *   rebuilt from the registry and re-checked on one interval, so pausing a
 *   Skill takes effect on the next tick.
 * - **A failed tick is a reported tick.** Every run writes a record, and a run
 *   that throws is recorded as failed rather than swallowed, because the previous
 *   behaviour — silence — is what let a whole missing subsystem go unnoticed.
 *
 * It also owns the two guards that keep a recurring gated Skill from turning into
 * a queue nobody reads (§7.3) or a run nobody can stop (§8.5): an approval still
 * waiting suppresses that trigger's re-fire, and a dispatch chain past its depth
 * limit is skipped rather than continued.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  buildScheduledTriggers,
  dueTriggers,
  scheduleStatus,
  type BlueprintScheduleCandidate,
  type ScheduledTrigger,
  type ScheduleIssue,
  type ScheduleStatus,
} from '../adk/trigger-schedule';
import { parseCron, type CronSchedule } from '../adk/cron';
import {
  createDynamicTriggerRecord,
  resolveRecordOwner,
  SYSTEM_TRIGGER_OWNER,
  type DynamicTriggerRecord,
  type MissionScheduleRecord,
  type PersistedTriggerRecord,
} from '../adk/triggers';
import type { AssistantWorkflow } from '../adk/workflow-common';
import type { Tool, ToolExecution } from '../types';
import logger from '../utils/logger';
import { CredentialRequiredError, ConfirmationRequiredError } from '../types';
import { createInMemoryTriggerRecordStore, type TriggerRecordStore } from './TriggerRecordStore';
import { isExpired } from '../adk/approvals';
import { MAX_EVENT_LOOP_DEPTH } from '../adk/events';
import { pendingApprovalStore as defaultPendingApprovalStore, type PendingApprovalStore } from './PendingApprovalStore';
import { clarificationCheckpointStore, type ClarificationCheckpointStore } from './ClarificationCheckpointStore';
import { recordRunTrace } from './RunTrace';

/** Default tick. A minute is the finest granularity cron can express here. */
const DEFAULT_POLL_INTERVAL_MS = 60_000;

/**
 * How long an unanswered approval from a scheduled run stays actionable (§7.3).
 * A day: the cron re-fires on its own, so an unanswered card is a missed window,
 * not a lost action, and a week-old approval would act on a different world.
 */
const SCHEDULE_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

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
  /** Why a run was skipped: the Skill is gone, or the record was disabled. */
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
  /** The schedule record's owner — the creating user, or the system bucket. */
  userId: string;
  metadata?: Record<string, unknown>;
  contextChunks?: Array<{ content: string; tokens: number; priority: number }>;
}

export interface TriggerSchedulerOptions {
  /** Registry the blueprint plan is derived from, so a new Skill schedules itself. */
  getTools: () => Tool[];
  /** Workflows that own those Skills, used to name the assistant on each run. */
  getWorkflows: () => AssistantWorkflow[];
  /**
   * The executor. Typed as the real entry point's signature rather than a
   * hand-rolled one, so a stub in a test has to answer the same questions the
   * caller asks of it: what the execution id was, whether it failed, and whether
   * it stopped for credentials.
   */
  execute: (
    tool: Tool,
    input: Record<string, unknown>,
    opts: { assistantId: string; workspaceId?: string; context?: Record<string, unknown> },
  ) => Promise<ToolExecution | CredentialRequiredError>;
  runMission?: (mission: MissionScheduleDispatch) => Promise<{ workflowId: string }>;
  store?: TriggerRecordStore;
  /**
   * The approval queue a gate writes to (§7.3). The scheduler reads it and only
   * reads it: an unanswered approval suppresses a re-fire, and an expired one is
   * swept. Nothing here approves anything — a cron schedule is not a standing
   * authorisation.
   */
  approvals?: PendingApprovalStore;
  /**
   * Clarification checkpoints (OD-35 D6). Read-only for the scheduler: an open
   * question from a previous occurrence suppresses the re-fire, exactly like an
   * unanswered approval, and an expired one is swept.
   */
  checkpoints?: ClarificationCheckpointStore;
  pollIntervalMs?: number;
  catchUpWindowMs?: number;
  /** Injected so tests can advance time instead of waiting for the wall clock. */
  now?: () => Date;
}

export class TriggerScheduler {
  /** Approval keys already reported as suppressing a re-fire, so one log line per trigger per tick at most. */
  private readonly suppressed = new Set<string>();
  private readonly options: Required<Omit<TriggerSchedulerOptions, 'store' | 'approvals' | 'checkpoints'>> & {
    store: TriggerRecordStore;
    approvals: PendingApprovalStore;
    checkpoints: ClarificationCheckpointStore;
  };
  private records: PersistedTriggerRecord[] = [];
  private readonly lastFiredAt = new Map<string, Date>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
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

  /**
   * Map every registered Skill to the assistant that owns it.
   *
   * A scheduled run has to name its assistant, because the executor refuses to
   * run a Skill without assistant context. Skills shared between assistants would
   * be ambiguous, so the first workflow that claims a Skill id wins and the rest
   * are ignored — the alternative, firing the same Skill twice per period, is far
   * worse than picking one owner deterministically.
   */
  private blueprintTriggers(): BlueprintScheduleCandidate[] {
    const owners = new Map<string, string>();
    for (const workflow of this.options.getWorkflows()) {
      const assistantId = (workflow.assistant || '').trim().toLowerCase();
      for (const skill of workflow.skills ?? []) {
        if (!owners.has(skill.id)) owners.set(skill.id, assistantId);
      }
    }

    const candidates: BlueprintScheduleCandidate[] = [];
    for (const tool of this.options.getTools()) {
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

  /** Load persisted adaptations and rebuild the plan. Safe to call repeatedly. */
  async refresh(): Promise<void> {
    this.records = await this.options.store.list();
    this.lastFiredAt.clear();
    for (const record of this.records) {
      if (record.lastFiredAt) {
        const key = record.recordType === 'mission-schedule'
          ? `mission:${record.id}`
          : `dynamic:${record.id}`;
        const lastFiredAt = new Date(record.lastFiredAt);
        if (!Number.isNaN(lastFiredAt.getTime())) this.lastFiredAt.set(key, lastFiredAt);
      }
    }
  }

  private plan(): { triggers: ScheduledTrigger[]; issues: ScheduleIssue[] } {
    const dynamicRecords = this.records.filter(
      (record): record is DynamicTriggerRecord => record.recordType !== 'mission-schedule',
    );
    return buildScheduledTriggers(this.blueprintTriggers(), dynamicRecords);
  }

  /** Every schedule the platform currently honours, with its next and last fire. */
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
        overdue: record.enabled && this.missionFireTime(schedule, now, last) !== null,
      });
    }
    return { schedules, issues };
  }

  /**
   * Create the adaptation a user asked for in chat: "run this every Monday at 9".
   *
   * This is the first real caller of `createDynamicTriggerRecord`; until now the
   * type existed with a comment describing exactly this use case and no way to
   * produce a record.
   */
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
      throw new Error('Mission schedule id must use the mission-schedule- prefix and a safe identifier');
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
    // A tick that outlasts its interval must not overlap the next one: the same
    // trigger firing twice in a row is worse than a late one.
    if (this.ticking) return [];
    this.ticking = true;
    try {
      await this.sweepApprovals();
      await this.sweepClarificationCheckpoints();
      const now = this.options.now();
      const { triggers, issues } = this.plan();
      for (const issue of issues) {
        // Cadence rejections (prose cadences that need an exact cron expression)
        // are authoring-time concerns already surfaced by the validator and the
        // /triggers list endpoint. Do not log them as warnings on every tick.
        if (issue.message.includes('cadence')) continue;
        logger.warn({ skillId: issue.skillId, key: issue.key }, issue.message);
      }

      const due = dueTriggers(triggers, now, this.lastFiredAt, this.options.catchUpWindowMs);
      const results: ScheduledRunResult[] = [];
      for (const trigger of due) {
        // An unanswered approval for this trigger means the previous occurrence is
        // still waiting for a human. Firing again would stack a second card for an
        // action nobody has approved yet, so the occurrence is skipped — and
        // recorded as skipped, because silence here reads as "it ran".
        const blocking = await this.blockingApproval(trigger);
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
          this.lastFiredAt.set(trigger.key, now);
          const checkpointError = await this.persistLastFiredAt(trigger.key, now);
          if (checkpointError) results[results.length - 1]!.checkpointError = checkpointError;
          continue;
        }
        // An open clarification question (OD-35 D6) suppresses the re-fire the
        // same way an unanswered approval does: firing again would ask the same
        // question a second time while the first one is still on the table.
        const blockingQuestion = await this.blockingCheckpoint(trigger);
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
          this.lastFiredAt.set(trigger.key, now);
          const checkpointError = await this.persistLastFiredAt(trigger.key, now);
          if (checkpointError) results[results.length - 1]!.checkpointError = checkpointError;
          continue;
        }
        const result = await this.fire(trigger, now);
        results.push(result);
        // Recorded whether or not the run succeeded. A trigger that throws every
        // period must not be retried within the same period, and a trigger that
        // stopped existing should not fire again either.
        this.lastFiredAt.set(trigger.key, now);
        const checkpointError = await this.persistLastFiredAt(trigger.key, now);
        if (checkpointError) result.checkpointError = checkpointError;
      }

      for (const record of this.records) {
        if (record.recordType !== 'mission-schedule' || !record.enabled) continue;
        const schedule = parseCron(record.cron);
        if (!schedule.valid) {
          logger.warn({ scheduleId: record.id, error: schedule.error }, 'Mission schedule cannot be evaluated');
          continue;
        }
        const key = `mission:${record.id}`;
        const scheduledFor = this.missionFireTime(schedule, now, this.lastFiredAt.get(key));
        if (!scheduledFor) continue;

        const result = await this.fireMission(record, scheduledFor, now);
        results.push(result);
        if (result.status !== 'failed') {
          this.lastFiredAt.set(key, scheduledFor);
          const checkpointError = await this.persistLastFiredAt(key, scheduledFor);
          if (checkpointError) result.checkpointError = checkpointError;
        }
      }

      this.recordHistory(results);
      return results;
    } finally {
      this.ticking = false;
    }
  }

  /**
   * The pending approval that blocks this trigger, if any (§7.3).
   *
   * Keyed on the trigger, not the execution: a fresh execution id is minted each
   * fire, so the only thing that links two occurrences of one schedule is the
   * trigger key recorded on the approval.
   */
  private async blockingApproval(trigger: ScheduledTrigger): Promise<{ executionId: string } | undefined> {
    let pending;
    try {
      pending = (await this.options.approvals.list()).filter(
        (approval) => approval.status === 'pending' && approval.triggerKey === trigger.key,
      );
    } catch (err) {
      logger.warn(
        { key: trigger.key, err: err instanceof Error ? err.message : String(err) },
        'Could not read the approval queue; firing as usual',
      );
      return undefined;
    }
    const live = pending.find((approval) => !isExpired(approval, this.options.now()));
    if (live) {
      this.suppressed.add(trigger.key);
      return { executionId: live.executionId };
    }
    return undefined;
  }

  /**
   * The open clarification question blocking this trigger, if any (OD-35 D6).
   * Keyed on the trigger like the approval block: the pause survives across
   * occurrences, so only the trigger key links the question to the schedule.
   */
  private async blockingCheckpoint(trigger: ScheduledTrigger): Promise<{ executionId: string } | undefined> {
    let waiting: Awaited<ReturnType<ClarificationCheckpointStore['list']>>;
    try {
      waiting = await this.options.checkpoints.list('waiting');
    } catch (err) {
      logger.warn(
        { key: trigger.key, err: err instanceof Error ? err.message : String(err) },
        'Could not read the checkpoint store; firing as usual',
      );
      return undefined;
    }
    const live = waiting.find(
      (checkpoint) => checkpoint.triggerKey === trigger.key && new Date(checkpoint.expiresAt) > this.options.now(),
    );
    return live ? { executionId: live.executionId } : undefined;
  }

  /**
   * Expire clarification questions nobody answered (OD-35 D6), mirroring the
   * approval sweep: the record stays as the audit trail of an unanswered ask.
   */
  private async sweepClarificationCheckpoints(): Promise<void> {
    const now = this.options.now();
    try {
      const waiting = await this.options.checkpoints.list('waiting');
      for (const checkpoint of waiting) {
        if (new Date(checkpoint.expiresAt) > now) continue;
        await this.options.checkpoints.resolve(checkpoint.executionId, 'expired', {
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

  /**
   * Mark approvals whose window has closed as expired (§7.3).
   *
   * Swept on the scheduler's tick because that is the only clock in the system
   * that runs whether or not anyone is looking at the UI. An expired record is
   * not deleted: it is the audit trail for "nobody answered this", which is the
   * question an operator asks after an action did not happen.
   */
  private async sweepApprovals(): Promise<void> {
    const now = this.options.now();
    try {
      const pending = await this.options.approvals.list();
      for (const approval of pending) {
        if (approval.status !== 'pending' || !isExpired(approval, now)) continue;
        await this.options.approvals.resolve(approval.executionId, 'expired', {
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

  /**
   * The user a scheduled run belongs to: the owner of the persisted record it
   * fires from, or the system bucket for a blueprint trigger, which no user
   * asked for (OD-25 D1).
   */
  private ownerOf(trigger: ScheduledTrigger): string {
    if (trigger.source !== 'dynamic' || !trigger.recordId) return SYSTEM_TRIGGER_OWNER;
    const record = this.records.find((candidate) => candidate.id === trigger.recordId);
    return resolveRecordOwner(record?.owner);
  }

  private async fire(trigger: ScheduledTrigger, now: Date): Promise<ScheduledRunResult> {
    const base: Omit<ScheduledRunResult, 'status'> = {
      key: trigger.key,
      target: 'skill',
      skillId: trigger.skillId,
      assistantId: trigger.assistantId,
      firedAt: now.toISOString(),
    };

    const tool = this.options.getTools().find((candidate) => candidate.id === trigger.skillId);
    if (!tool) {
      return { ...base, status: 'skipped', reason: 'skill is no longer registered' };
    }

    try {
      const result = await this.options.execute(tool, trigger.defaultInput, {
        assistantId: trigger.assistantId,
        context: {
          triggeredBy: 'schedule',
          triggerKey: trigger.key,
          cron: trigger.cron,
          // The run belongs to whoever owns the trigger record, so storage the
          // Skill writes lands in that user's scope (OD-25 D1).
          userId: this.ownerOf(trigger),
          // A schedule is not a standing authorisation, so an approval a human
          // granted for one occurrence does not carry into the next (§7.2).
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
      this.suppressed.delete(trigger.key);
      return { ...base, status: 'completed', executionId };
    } catch (err) {
      if (err instanceof ConfirmationRequiredError) {
        // The expected outcome for a gated Skill, not a failure: the run stopped
        // and the approval queue now holds the record a human answers (§7.3).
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

  private missionFireTime(schedule: CronSchedule, now: Date, lastFiredAt?: Date): Date | null {
    let occurrence = schedule.nextFireAfter(
      lastFiredAt ?? new Date(now.getTime() - this.options.catchUpWindowMs),
    );
    if (!occurrence || occurrence > now) return null;

    while (true) {
      const next = schedule.nextFireAfter(occurrence);
      if (!next || next > now) return occurrence;
      occurrence = next;
    }
  }

  private async fireMission(
    record: MissionScheduleRecord,
    scheduledFor: Date,
    now: Date,
  ): Promise<ScheduledRunResult> {
    const key = `mission:${record.id}`;
    const scheduledForIso = scheduledFor.toISOString();
    const occurrenceHash = createHash('sha256')
      .update(`${record.id}:${scheduledForIso}`)
      .digest('hex')
      .slice(0, 32);
    const missionId = `scheduled-${occurrenceHash}`;
    const base: Omit<ScheduledRunResult, 'status'> = {
      key,
      target: 'mission',
      scheduleId: record.id,
      missionId,
      assistantId: record.assistantId,
      firedAt: now.toISOString(),
      scheduledFor: scheduledForIso,
    };

    try {
      const { workflowId } = await this.options.runMission({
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

  private async persistLastFiredAt(key: string, firedAt: Date): Promise<string | undefined> {
    const recordId = key.startsWith('dynamic:')
      ? key.slice('dynamic:'.length)
      : key.startsWith('mission:')
        ? key.slice('mission:'.length)
        : undefined;
    if (!recordId) return undefined;
    const index = this.records.findIndex((record) => record.id === recordId);
    if (index < 0) return undefined;

    const record = this.records[index]!;
    const updated: PersistedTriggerRecord = {
      ...record,
      lastFiredAt: firedAt.toISOString(),
      updatedAt: this.options.now().toISOString(),
    };
    try {
      await this.options.store.save(updated);
      this.records[index] = updated;
      return undefined;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ key, error: message }, 'Failed to persist schedule fire checkpoint');
      return message;
    }
  }

  private recordHistory(results: ScheduledRunResult[]): void {
    if (results.length === 0) return;
    this.history.unshift(...results);
    // Bounded so a busy scheduler cannot grow the process heap without limit;
    // the workspace history is the durable record, this is only for diagnostics.
    if (this.history.length > 200) this.history.length = 200;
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
    // Do not hold the event loop open on a graceful shutdown.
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