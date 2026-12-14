/**
 * Subscriber matching — utilities for matching subscribers to events.
 */

export function subscriberMatches(subscriberEventId: string | undefined, eventId: string): boolean {
  if (typeof subscriberEventId !== 'string') return false;
  const wanted = subscriberEventId.trim();
  return wanted !== '' && wanted === eventId;
}
