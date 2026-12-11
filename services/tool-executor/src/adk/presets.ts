/**
 * Canonical authoring presets (OD-35 D1).
 *
 * The three shapes authors reach for most — a read-only analyzer, a gated
 * mutator, a scheduled or event-driven worker — are already expressible with
 * `createDeclarativeCodeSkill`; these presets only fix the defaults the
 * hand-written equivalents use today, so there is one construction path and
 * the factory keeps its behaviour. Each preset is a reviewed claim: picking
 * `readOnlyAnalyzer` says "this Skill only reads", and the gate stamp it
 * writes is what the runtime acts on.
 *
 * Presets change no validation rule: `npm run adk:validate` sees the same
 * Tool it would see from the hand-written equivalent.
 */

import { createDeclarativeCodeSkill, type DeclarativeSkillOptions } from './code-skill-factory';
import type { Tool } from '../types';

/** Options for a Skill that only reads from an external system. */
export type ReadOnlyAnalyzerOptions = Omit<DeclarativeSkillOptions, 'confirmBeforeSend'> & {
  /**
   * An analyzer is never gated. Declared `false` rather than left unset so the
   * Tool records the decision instead of an accident of omission.
   */
  confirmBeforeSend?: false;
};

/** A Skill that reads from an external system and changes nothing. */
export function readOnlyAnalyzer(options: ReadOnlyAnalyzerOptions): Tool {
  return createDeclarativeCodeSkill({ ...options, confirmBeforeSend: false });
}

/** A Skill that acts on an external system on the user's behalf: always gated. */
export function gatedMutator(options: DeclarativeSkillOptions): Tool {
  return createDeclarativeCodeSkill({ ...options, confirmBeforeSend: true });
}

/** Options shared by the worker presets: triggers are derived, not passed. */
export type WorkerOptions = Omit<DeclarativeSkillOptions, 'triggers'>;

export interface ScheduleSpec {
  /** Cron expression when the schedule is cron-shaped. */
  cron?: string;
  /** Named cadence (`hourly`, `daily`, …) when it is not. */
  cadence?: string;
  defaultInput?: Record<string, unknown>;
}

/** A Skill fired by the scheduler, with no user-facing trigger. */
export function scheduledWorker(
  options: WorkerOptions & { schedule: ScheduleSpec },
): Tool {
  const { schedule, ...rest } = options;
  const trigger: { kind: 'schedule'; cron?: string; cadence?: string; defaultInput?: Record<string, unknown> } = { kind: 'schedule' };
  if (schedule.cron !== undefined) trigger.cron = schedule.cron;
  if (schedule.cadence !== undefined) trigger.cadence = schedule.cadence;
  if (schedule.defaultInput !== undefined) trigger.defaultInput = schedule.defaultInput;
  return createDeclarativeCodeSkill({ ...rest, triggers: [trigger] });
}

/** A Skill fired when an upstream Skill announces `eventId`; never user-facing. */
export function eventWorker(
  options: WorkerOptions & { eventId: string; on?: string; eventSource?: string },
): Tool {
  const { eventId, on, eventSource, ...rest } = options;
  const trigger = {
    kind: 'event' as const,
    eventId,
    ...(on !== undefined ? { on } : {}),
    ...(eventSource !== undefined ? { eventSource } : {}),
  };
  return createDeclarativeCodeSkill({ ...rest, triggers: [trigger] });
}
