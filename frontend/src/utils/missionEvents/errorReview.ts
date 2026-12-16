import type { FeedEvent } from "../../stores/feedStore";
import { FAILURE_LABELS, FAILURE_LIFECYCLE_TYPES } from "./eventTypes";
import {
  isJsonPayload,
  sanitizeAgentMessage,
  stripInternalReasoning,
} from "./sanitization";
import { friendlyMissionErrorText } from "./errorText";

// Re-exported so existing imports from `missionEvents/errorReview` keep working;
// the implementations live in their own modules.
export { friendlyMissionErrorText } from "./errorText";
export { missionGapText } from "./gapText";
export { missionReviewMessage } from "./reviewMessage";

/**
 * The failure reason is stored on the mission state. Older mission events were
 * persisted without it, so the reason is taken from the mission state whenever
 * the event itself does not carry one.
 */
export function friendlyMissionError(error: string): string {
  const friendly = friendlyMissionErrorText(error);
  const sanitized = sanitizeAgentMessage(friendly, "").text;
  if (sanitized) return sanitized;
  // A structured payload with no readable message is internal data, not an
  // error a person can act on. Never echo the raw object into the feed.
  if (isJsonPayload(friendly.trim()))
    return "The Agent returned internal data instead of a readable result.";
  return stripInternalReasoning(friendly);
}

export function applyMissionError(
  events: FeedEvent[],
  missionError?: string,
): FeedEvent[] {
  if (!missionError) return events;
  return events.map((event) => {
    const type = String(event.type);
    if (!FAILURE_LIFECYCLE_TYPES.has(type)) return event;
    const existing = event.metadata?.error ?? event.metadata?.reason;
    if (typeof existing === "string" && existing.trim().length > 0)
      return event;
    return {
      ...event,
      message: `${FAILURE_LABELS[type] || "Mission failed"}: ${friendlyMissionError(missionError)}`,
      metadata: { ...(event.metadata || {}), error: missionError },
    };
  });
}
