/**
 * Durable staging for event-triggered runs (Audit 1, Fix A).
 *
 * An event-triggered run's input is exactly `{ upstreamData, workspaceId }` and,
 * until now, that envelope died with the run unless the Skill itself called
 * `ctx.store.save` — which the Audit 1 HIGH list showed most do not. The
 * dispatcher stages the envelope BEFORE invoking the Skill and records the
 * run's outcome (or its failure) on the same entry afterwards, so a crashed,
 * gated, or not-connected run still leaves its payload readable under the
 * owning Skill's key.
 *
 * Staging lives in its own collection (`internal`) with `event-stage/<skillId>`
 * keys. Reference pickers and dashboards read only manifest-declared stores, so
 * nothing surfaces these records; the collection name and key shape are the
 * contract that keeps it that way.
 *
 * Every write is best-effort by contract: a staging failure is logged and
 * dropped, never allowed to block or fail the run itself.
 */

import { randomUUID } from 'node:crypto';
import logger from '../utils/logger';
import { resolveRecordOwner } from '../adk/triggers';
import {
  isValidKeyName,
  loadSkillStoreRecord,
  writeSkillStoreRecord,
} from './skillStoreRecords';

/** Dedicated collection no manifest references, so pickers never list it. */
export const EVENT_STAGE_COLLECTION = 'internal';

/** Per-skill key prefix inside that collection. */
const EVENT_STAGE_KEY_PREFIX = 'event-stage/';

/** History kept per skill: enough to see what arrived, bounded so it cannot grow away. */
export const MAX_STAGED_RUNS = 20;

export type EventRunOutcome = 'staged' | 'success' | 'failed' | 'aborted';

export interface EventStageRun {
  id: string;
  skillId: string;
  /** The event id that fired this run, when the dispatcher knows it. */
  eventId?: string;
  emittedAt: string;
  upstreamData: unknown;
  outcome: EventRunOutcome;
  /** The run's result once it has one; the payload a gated run never acted on. */
  result?: unknown;
  error?: string;
  recordedAt: string;
}

export interface EventStageRecord {
  skillId: string;
  runs: EventStageRun[];
}

/** The staging key one Skill's event history lives under, or null if the skill id is not key-safe.
 * Dot-only segments are refused explicitly: the shape is a store address built from
 * a skill id, so it must never be able to name a parent directory. */
export function eventStageKey(skillId: string): string | null {
  const segments = skillId.split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) return null;
  const key = EVENT_STAGE_KEY_PREFIX + skillId;
  return isValidKeyName(key) ? key : null;
}

/** Insert (or replace by id) one run, newest first, capped. Pure. */
export function upsertStagedRun(
  current: EventStageRecord | null,
  run: EventStageRun,
  cap: number = MAX_STAGED_RUNS,
): EventStageRecord {
  const runs = (current && Array.isArray(current.runs) ? current.runs : []).filter(
    (existing) => !(existing && existing.id === run.id),
  );
  runs.unshift(run);
  return { skillId: run.skillId, runs: runs.slice(0, cap) };
}

/**
 * Outcome of a dispatched run, read off the nested executor's envelope. A
 * confirmation refusal is an abort — the run never acted — while every other
 * reported failure is a failed run that may have acted.
 */
export function classifyRunOutcome(
  result: Record<string, unknown> | null | undefined,
): { outcome: 'success' | 'failed' | 'aborted'; error?: string } {
  if (!result || result.success !== false) return { outcome: 'success' };
  const error =
    typeof result.error === 'string' && result.error.trim()
      ? result.error.trim()
      : 'Event-triggered run reported failure without an error message';
  if (/confirm/i.test(error)) return { outcome: 'aborted', error };
  return { outcome: 'failed', error };
}

async function persistStagedRun(skillId: string, run: EventStageRun, owner: string, tenantId?: string): Promise<void> {
  const key = eventStageKey(skillId);
  if (!key) {
    logger.warn({ skillId }, 'Event staging skipped: skill id is not a valid store key');
    return;
  }
  // loadSkillStoreRecord returns the wrapper record; the payload lives under .data.
  const wrapper = await loadSkillStoreRecord(EVENT_STAGE_COLLECTION, key, owner, tenantId);
  const current = wrapper && wrapper.data !== undefined ? (wrapper.data as EventStageRecord) : null;
  const merged = upsertStagedRun(current, run);
  // Already merged here; a second id-merge would only redo the work.
  await writeSkillStoreRecord({
    collection: EVENT_STAGE_COLLECTION,
    key,
    data: merged,
    owner,
    ...(tenantId ? { tenantId } : {}),
    source: 'event-run-staging',
    reconcile: false,
  });
}

/**
 * Stage the envelope of an event-triggered run before the Skill executes.
 * Resolves to the staged run id, or null when staging failed — the caller runs
 * the Skill either way.
 */
export async function stageEventEnvelope(opts: {
  skillId: string;
  eventId?: string;
  upstreamData: unknown;
  owner?: string;
  tenantId?: string;
}): Promise<string | null> {
  const owner = resolveRecordOwner(opts.owner);
  const now = new Date().toISOString();
  const run: EventStageRun = {
    id: randomUUID(),
    skillId: opts.skillId,
    ...(opts.eventId ? { eventId: opts.eventId } : {}),
    emittedAt: now,
    upstreamData: opts.upstreamData === undefined ? null : opts.upstreamData,
    outcome: 'staged',
    recordedAt: now,
  };
  try {
    await persistStagedRun(opts.skillId, run, owner, opts.tenantId);
    return run.id;
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), skillId: opts.skillId },
      'Event envelope staging failed; run proceeds without a staged trace',
    );
    return null;
  }
}

/**
 * Record how the run ended on its staged entry. Best effort: the outcome is a
 * trace, not a dependency, so a failure to record is logged and dropped. A run
 * whose envelope staging already failed gets a fresh entry carrying the
 * outcome alone — the trace of what happened still lands.
 */
export async function recordEventRunOutcome(opts: {
  skillId: string;
  runId: string | null;
  outcome: 'success' | 'failed' | 'aborted';
  result?: unknown;
  error?: string;
  owner?: string;
  tenantId?: string;
}): Promise<void> {
  if (!opts.runId) return;
  const owner = resolveRecordOwner(opts.owner);
  try {
    const key = eventStageKey(opts.skillId);
    if (!key) return;
    // loadSkillStoreRecord returns the wrapper record; the payload lives under .data.
    const wrapper = await loadSkillStoreRecord(EVENT_STAGE_COLLECTION, key, owner, opts.tenantId);
    const current = wrapper && wrapper.data !== undefined ? (wrapper.data as EventStageRecord) : null;
    const existing = Array.isArray(current?.runs)
      ? current!.runs.find((run) => run && run.id === opts.runId)
      : undefined;
    const updated: EventStageRun = {
      ...(existing ?? {
        id: opts.runId,
        skillId: opts.skillId,
        emittedAt: new Date().toISOString(),
        upstreamData: null,
      }),
      outcome: opts.outcome,
      ...(opts.result !== undefined ? { result: opts.result } : {}),
      ...(opts.error ? { error: opts.error } : {}),
      recordedAt: new Date().toISOString(),
    };
    await persistStagedRun(opts.skillId, updated, owner, opts.tenantId);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), skillId: opts.skillId, runId: opts.runId },
      'Event run outcome staging failed',
    );
  }
}
