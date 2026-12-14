import type { SkillTrigger, Tool } from '../../types';
import { parseCadence, parseCron } from '../cron';
import { emittedEventIds } from '../events';
import { delegatedTools } from './events-index';
import type { AddValidationFinding } from './types';

export interface TriggerValidationContext {
  skill: Tool;
  assistantId: string;
  sourceFile: string;
  producibleEventIds?: Set<string>;
  eventProducers?: Map<string, Tool[]>;
  add: AddValidationFinding;
}

type EventTrigger = Extract<SkillTrigger, { kind: 'event' }>;
type ScheduleTrigger = Extract<SkillTrigger, { kind: 'schedule' }>;

function validateEventTrigger(trigger: EventTrigger, ctx: TriggerValidationContext): void {
  const { skill, assistantId, sourceFile } = ctx;
  // The matcher compares ids exactly, so a prose-only subscription reads as a
  // working edge in the Overview and never fires. A warning rather than an
  // error: the prose records an intent worth keeping, and the id it should name
  // is named here.
  const eventId = typeof trigger.eventId === 'string' ? trigger.eventId.trim() : '';
  if (eventId === '') {
    ctx.add(
      'matchable-event-trigger',
      'warning',
      `${sourceFile}.triggers`,
      `declares an event trigger on "${String(trigger.on ?? trigger.eventSource ?? 'an unnamed event')}" with no eventId, ` +
        'so nothing will ever fire it: the runtime matches event ids exactly and cannot read prose. ' +
        'Give this trigger the eventId of the Skill that produces that domain event — a Skill announces its own ' +
        'completion as "<assistantId>.<its-own-skillId>.completed", or as its declared emitEvent.',
    );
  } else if (
    ctx.producibleEventIds?.has(eventId) &&
    ctx.eventProducers?.get(eventId)?.some(
      (producer) =>
        delegatedTools(producer).includes(skill.id) || delegatedTools(skill).includes(producer.id),
    )
  ) {
    // The delegation already runs this Skill, and so does the subscription.
    // A `represent` Skill reached by both performs its action twice for one
    // upstream run: allocating resources, sending a message, filing a ticket.
    ctx.add(
      'redundant-delegation-subscription',
      'warning',
      `${sourceFile}.triggers`,
      `subscribes to "${eventId}", but the Skill that announces it already delegates to this one ` +
        '(or is delegated to by it), so each run arrives twice over. Keep one path: either the ' +
        'orchestrator delegates and this Skill does not subscribe, or the reverse.',
    );
  } else if (emittedEventIds(skill, assistantId).includes(eventId)) {
    // A subscription is also a dispatch edge. Naming your own event makes
    // the runtime re-run you once per emission, which for a `represent`
    // Skill means performing the action twice.
    ctx.add(
      'self-subscribing-event-trigger',
      'error',
      `${sourceFile}.triggers`,
      `subscribes to "${eventId}", which is the event this Skill itself announces, so each run would ` +
        'trigger another run of the same Skill. Subscribe to the id a different Skill declares.',
    );
  } else if (ctx.producibleEventIds && !ctx.producibleEventIds.has(eventId)) {
    // Machine-matchable but unreachable: the id looks right, so this is
    // worse than prose, because it reads as a working integration. Either a
    // producer has not been given this id yet, or the id is wrong.
    ctx.add(
      'unresolvable-event-id',
      'warning',
      `${sourceFile}.triggers`,
      `subscribes to "${eventId}" but no Skill announces that id, and the trigger does not declare ` +
        'externalEvent, so nothing will ever fire it. Point it at the eventId a producer declares ' +
        '(or at "<assistantId>.<its-own-skillId>.completed"), or set externalEvent: true if a producer ' +
        'outside stage7 publishes that id.',
    );
  }
}

function validateScheduleTrigger(trigger: ScheduleTrigger, ctx: TriggerValidationContext): void {
  const { sourceFile } = ctx;
  // A declared cron is a claim that a schedule exists, so an expression the
  // parser cannot read is always a bug and fails the build. No shipped
  // declaration trips this (the scheduler-agreement test pins that), so the
  // gate is prospective: it stops a new one landing, it does not judge the
  // old ones.
  if (typeof trigger.cron === 'string' && trigger.cron.trim() !== '') {
    const parsed = parseCron(trigger.cron);
    if (!parsed.valid) {
      ctx.add(
        'invalid-cron-expression',
        'error',
        `${sourceFile}.triggers`,
        `declares cron "${trigger.cron}" which does not parse: ${parsed.error ?? 'invalid expression'}. ` +
          'Declare a five-field minute-first cron expression, such as "0 9 * * 1" for Mondays at 09:00.',
      );
    }
    return;
  }

  // A `cadence` only becomes a live schedule when it has exactly one reading.
  // The rest is prose the scheduler must refuse rather than guess at, so catch
  // it here where the author can still fix it. A warning rather than an error:
  // the catalogue still ships cadences that name no period at all ("Periodic
  // DR readiness check"), a sole trigger cannot simply be deleted from an
  // isSkill Skill, and picking a time is a product decision — so the dead
  // declaration is reported and the scheduler leaves it unfired until the
  // author names a cron or a shorthand.
  const shorthand = typeof trigger.cadence === 'string' ? trigger.cadence : '';
  if (!parseCadence(shorthand).valid) {
    ctx.add(
      'unschedulable-cadence',
      'warning',
      `${sourceFile}.triggers`,
      `declares a schedule trigger on "${shorthand || 'no schedule expression'}" with no cron, ` +
        'so nothing will ever run it: the cadence does not say when it fires. Named periods (daily, weekly, ' +
        'monthly) leave the time open and anything qualified ("during configured windows", "when X completes") ' +
        'is conditional. Declare cron with an exact expression, such as "0 9 * * 1" for Mondays at 09:00.',
    );
  }
}

export function validateSkillTriggers(ctx: TriggerValidationContext): void {
  for (const trigger of ctx.skill.triggers ?? []) {
    if (trigger.kind === 'event') {
      validateEventTrigger(trigger, ctx);
      continue;
    }
    if (trigger.kind !== 'schedule') continue;
    validateScheduleTrigger(trigger, ctx);
  }
}
