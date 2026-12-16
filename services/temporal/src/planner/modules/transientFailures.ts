/**
 * Failures that say nothing about the plan and can be retried against another
 * eligible model: a provider that timed out, a completion deadline that
 * expired with models still available, or a transient upstream error.
 */
export const TRANSIENT_BRAIN_FAILURE_PATTERNS: RegExp[] = [
  /Brain request failed \(5\d\d\)/i,
  /Brain returned a completion without content/i,
  /Brain request timed out/i,
  /Provider request timed out/i,
  /BRAIN_COMPLETION_DEADLINE/,
  /Brain completion deadline/i,
  /\bfetch failed\b/i,
  /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED/i,
];

export function isTransientBrainFailure(message: string): boolean {
  return TRANSIENT_BRAIN_FAILURE_PATTERNS.some((pattern) => pattern.test(message));
}
