/**
 * Reduces raw mission failure payloads (structured JSON errors, runtime API
 * failures, timeouts, model-routing failures) into a short sentence a person
 * can act on. Kept separate from `friendlyMissionError` so the parsing rules
 * can be reasoned about and tested on their own.
 */

/** Pulls a human message out of a structured JSON error payload, if it has one. */
function extractJsonErrorMessage(trimmed: string): string | null {
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      const inner = parsed.error.trim();
      if (typeof parsed.message === "string" && parsed.message.trim()) {
        const msg = parsed.message.trim();
        // If error is very generic and message is more specific, use message
        if (
          /^(error|something went wrong|failed)$/i.test(inner) &&
          msg.length > inner.length
        ) {
          return msg;
        }
      }
      if (inner.startsWith("{")) {
        try {
          const innerParsed = JSON.parse(inner);
          if (
            innerParsed &&
            typeof innerParsed === "object" &&
            typeof innerParsed.message === "string"
          ) {
            return innerParsed.message.trim();
          }
          if (
            innerParsed &&
            typeof innerParsed === "object" &&
            typeof innerParsed.error === "string"
          ) {
            return innerParsed.error.trim();
          }
        } catch {
          // inner is not valid JSON; fall through to `inner` itself
        }
      }
      return inner;
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message.trim();
    }
    if (typeof parsed.reason === "string" && parsed.reason.trim()) {
      return parsed.reason.trim();
    }
  } catch {
    // Fall through to pattern matching
  }
  return null;
}

/** Formats a runtime API failure line, including timeout and model-routing cases. */
function formatRuntimeFailure(trimmed: string): string {
  const runtimeFailure = trimmed.match(
    /^Agent Runtime API \S+ failed \((\d{3})\):\s*(.+)$/i,
  );
  if (!runtimeFailure) {
    return `Mission agent request failed. Details: ${trimmed}`;
  }
  const detail = runtimeFailure[2].trim();
  const timeout = detail.match(/timed out after (\d+)ms/i);
  if (timeout) {
    const milliseconds = Number(timeout[1]);
    const duration =
      milliseconds >= 60_000
        ? `${Math.round(milliseconds / 60_000)} minute(s)`
        : `${Math.round(milliseconds / 1_000)} second(s)`;
    return `Mission agent request timed out after ${duration}. The planner did not finish generating a plan.`;
  }
  if (
    /MODEL_SELECTION_EXHAUSTED|No models are eligible|No model available|none completed the request/i.test(
      detail,
    )
  ) {
    return "Planning stopped because no eligible LLM provider was available. Restore or configure an eligible provider, then retry.";
  }
  if (/Brain model routing made no progress/i.test(detail)) {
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
