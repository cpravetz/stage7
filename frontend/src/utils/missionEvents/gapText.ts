import { isInternalReasoning, sanitizeAgentMessage } from "./sanitization";

/**
 * Reduces the evidence gaps the evaluator reports to statements that make
 * sense to a person, dropping the internal receipt/step detail that explains
 * how the agents inspected the work.
 */
export function missionGapText(gaps: string[]): string {
  const messages = gaps
    .map((gap) => sanitizeAgentMessage(gap, "").text)
    .filter((gap) => gap.length > 0 && !isInternalReasoning(gap))
    .map((gap) =>
      gap
        .replace(/\bTask\s+"[^"]*"\s*\([^)]*\)\s*/gi, "")
        .replace(/\bPhase\s+"[^"]*"\s*\([^)]*\)\s*/gi, "")
        .replace(
          /\b(?:Biz[A-Za-z0-9_-]+:)?(?:phase|task)-[A-Za-z0-9:_.-]+\b/gi,
          "",
        )
        .replace(/\s{2,}/g, " ")
        .trim(),
    )
    .map((gap) =>
      /is (?:incomplete|failed), not completed/i.test(gap)
        ? "One remaining result could not be verified from the saved evidence."
        : gap,
    )
    .filter(Boolean);
  if (messages.length === 0)
    return "Some remaining work could not be verified. Resume from saved progress.";
  return [...new Set(messages)].slice(0, 6).join(" ");
}
