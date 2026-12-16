/**
 * Reduces raw mission failure payloads (structured JSON errors, runtime API
 * failures, timeouts, model-routing failures) into a short sentence a person
 * can act on. Kept separate from `friendlyMissionError` so the parsing rules
 * can be reasoned about and tested on their own.
 */

const GENERIC_ERROR_PATTERN = /^(error|something went wrong|failed)$/i;
const MODEL_SELECTION_PATTERN =
  /MODEL_SELECTION_EXHAUSTED|No models are eligible|No model available|none completed the request/i;
const BRAIN_ROUTING_PATTERN = /Brain model routing made no progress/i;
const RUNTIME_FAILURE_PATTERN = /^Agent Runtime API \S+ failed \((\d{3})\):\s*(.+)$/i;
const RUNTIME_TIMEOUT_PATTERN = /timed out after (\d+)ms/i;

function trimmedStringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function messageFromInnerJson(inner: string): string | null {
  if (!inner.startsWith("{")) return null;
  try {
    const innerParsed: unknown = JSON.parse(inner);
    if (!innerParsed || typeof innerParsed !== "object") return null;
    const record = innerParsed as Record<string, unknown>;
    if (typeof record.message === "string") return record.message.trim();
    if (typeof record.error === "string") return record.error.trim();
    return null;
  } catch {
    // inner payload not JSON — fall through to raw text
    return null;
  }
}

function messageFromErrorField(
  parsed: Record<string, unknown>,
): string | null {
  const inner = trimmedStringField(parsed.error);
  if (!inner) return null;
  const msg = trimmedStringField(parsed.message);
  if (msg && GENERIC_ERROR_PATTERN.test(inner) && msg.length > inner.length) {
    return msg;
  }
  const innerMessage = messageFromInnerJson(inner);
  if (innerMessage !== null) return innerMessage;
  return inner;
}

function messageFromMessageOrReason(
  parsed: Record<string, unknown>,
): string | null {
  for (const key of ["message", "reason"] as const) {
    const value = trimmedStringField(parsed[key]);
    if (value) return value;
  }
  return null;
}

/** Pulls a human message out of a structured JSON error payload, if it has one. */
function extractJsonErrorMessage(trimmed: string): string | null {
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    return (
      messageFromErrorField(record) ?? messageFromMessageOrReason(record)
    );
  } catch {
    return null;
  }
}

function runtimeTimeoutMessage(detail: string): string | null {
  const timeout = detail.match(RUNTIME_TIMEOUT_PATTERN);
  if (!timeout) return null;
  const milliseconds = Number(timeout[1]);
  const duration =
    milliseconds >= 60_000
      ? `${Math.round(milliseconds / 60_000)} minute(s)`
      : `${Math.round(milliseconds / 1_000)} second(s)`;
  return `Mission agent request timed out after ${duration}. The planner did not finish generating a plan.`;
}

/** Formats a runtime API failure line, including timeout and model-routing cases. */
function formatRuntimeFailure(trimmed: string): string {
  const runtimeFailure = trimmed.match(RUNTIME_FAILURE_PATTERN);
  if (!runtimeFailure) {
    return `Mission agent request failed. Details: ${trimmed}`;
  }
  const detail = runtimeFailure[2].trim();
  const timeoutMessage = runtimeTimeoutMessage(detail);
  if (timeoutMessage) return timeoutMessage;
  if (MODEL_SELECTION_PATTERN.test(detail)) {
    return "Planning stopped because no eligible LLM provider was available. Restore or configure an eligible provider, then retry.";
  }
  if (BRAIN_ROUTING_PATTERN.test(detail)) {
    return "Planning stopped because the Brain model router repeated a candidate without advancing. Check model-provider availability before retrying.";
  }
  return `Mission agent request failed (HTTP ${runtimeFailure[1]}). Check the mission activity for details.`;
}

export function friendlyMissionErrorText(error: string): string {
  const trimmed = (error || "").trim();
  if (!trimmed) {
    return "The mission failed with no error detail recorded. Check the mission activity or retry.";
  }

  const jsonMessage = extractJsonErrorMessage(trimmed);
  if (jsonMessage) return jsonMessage;

  if (
    /fetch failed|Agent Runtime API|network error|ECONNREFUSED|ENOTFOUND|timeout|status(?:Code)?:?\s*\d{3}|\{.*"success"\s*:/i.test(
      trimmed,
    )
  ) {
    return formatRuntimeFailure(trimmed);
  }
  return trimmed;
}
