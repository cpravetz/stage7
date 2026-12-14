import type { Tool } from '../../types';
import { emittedEventIds, completionEventId, outcomeEventId } from '../events';
import type { AssistantBlueprint } from '../types';

/** Lower-order tools a Skill declares it delegates to. */
export function delegatedTools(skill: Tool): string[] {
  const lower = (skill.manifest as Record<string, unknown> | undefined)?.lowerOrderTools;
  return Array.isArray(lower) ? lower.filter((id): id is string => typeof id === 'string') : [];
}

/**
 * Every event id a Skill in the catalogue can actually announce.
 *
 * An event id is a contract between a producer and a subscriber, and a
 * subscriber can only be reached if some Skill really publishes that exact id.
 * Prose cannot be matched at runtime, so an id that nothing produces is an edge
 * that will never fire — which is exactly how 39 event triggers sat in the
 * shipped catalogue looking like working integrations.
 *
 * The set spans every Assistant, because a producer and its subscriber are
 * frequently in different ones (marketing reacting to a content approval).
 */
export function producibleEventIds(blueprints: Iterable<AssistantBlueprint>): Set<string> {
  return producibleEventIndex(blueprints).ids;
}

/**
 * The same index, plus a map from id to the Skills that announce it.
 *
 * An id can have more than one producer across the catalogue, and telling them
 * apart matters: only the producer that delegates to you duplicates your run.
 */
export function producibleEventIndex(blueprints: Iterable<AssistantBlueprint>): {
  ids: Set<string>;
  producers: Map<string, Tool[]>;
} {
  const ids = new Set<string>();
  const producers = new Map<string, Tool[]>();
  const publish = (id: string, tool: Tool): void => {
    ids.add(id);
    producers.set(id, [...(producers.get(id) ?? []), tool]);
  };
  for (const blueprint of blueprints) {
    const assistantId = blueprint.manifest.id;
    for (const skill of [...blueprint.canonicalSkills, ...blueprint.lowerOrderTools]) {
      for (const id of emittedEventIds(skill, assistantId)) publish(id, skill);
      publish(completionEventId(assistantId, skill.id), skill);
      // Failures and aborts are announced too, so they are subscribable.
      publish(outcomeEventId(assistantId, skill.id, 'failed'), skill);
      publish(outcomeEventId(assistantId, skill.id, 'aborted'), skill);

      // An external producer is a legitimate origin for an id, but only when
      // someone declared it to be one.
      for (const trigger of skill.triggers ?? []) {
        if (trigger.kind !== 'event') continue;
        const externalId = trigger.externalEvent ? (trigger.eventId ?? '').trim() : '';
        if (externalId) publish(externalId, skill);
      }
    }
  }
  return { ids, producers };
}
