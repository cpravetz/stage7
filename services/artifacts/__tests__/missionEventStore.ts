import { createHash } from "node:crypto";

// Mirrors MongoStore.EVENT_DEDUP_WINDOW_MS: identical logical events re-emitted
// within this window (retry, resume replay, double broadcast) coalesce into one.
export const EVENT_DEDUP_WINDOW_MS = 10 * 60 * 1000;

export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return String(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${key}:${stableStringify((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return String(value);
}

export function missionEventFingerprint(missionId: string, event: any): string {
  const data =
    event && typeof event.data === "object" && !Array.isArray(event.data)
      ? event.data
      : {};
  const content = {
    message: data.message,
    content: data.content,
    question: data.question,
    response: data.response,
    error: data.error,
    reason: data.reason,
    output: data.output,
  };
  const payload = [
    missionId,
    String(event.type || ""),
    String(data.phaseId || ""),
    String(data.taskId || ""),
    String(data.correlationId || ""),
    stableStringify(content),
  ].join("|");
  return createHash("sha256").update(payload).digest("hex");
}

/** Appends an event into a mission's in-memory list, deduping recently emitted ones. */
export function appendMissionEventRecord(
  events: Map<string, any[]>,
  missionId: string,
  event: any,
): any {
  const now = event.timestamp || Date.now();
  const fingerprint = missionEventFingerprint(missionId, event);
  const id = event.id || `event:${missionId}|${fingerprint}|${now}`;
  const existing = (events.get(missionId) || []).find((stored) => {
    if (stored.fingerprint !== fingerprint) return false;
    const storedAt =
      typeof stored.timestamp === "number"
        ? stored.timestamp
        : new Date(stored.timestamp).getTime();
    return now - storedAt <= EVENT_DEDUP_WINDOW_MS;
  });
  if (existing) return existing;
  const e = { ...event, id, fingerprint, timestamp: now, missionId };
  const list = events.get(missionId) || [];
  list.push(e);
  events.set(missionId, list);
  return e;
}

/** Lists a mission's events, optionally filtered by type / omitting amendment plans. */
export function listMissionEventRecords(
  events: Map<string, any[]>,
  missionId: string,
  options?: { type?: string; omitAmendmentPlan?: boolean },
): any[] {
  return (events.get(missionId) || [])
    .filter((event) => !options?.type || event.type === options.type)
    .map((event) => {
      if (
        !options?.omitAmendmentPlan ||
        event.type !== "phase_plan_amended" ||
        !event.data
      )
        return event;
      const { plan: _plan, ...data } = event.data;
      return { ...event, data };
    });
}
