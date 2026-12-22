/**
 * Typed errors for HAUX core. Callers branch on `code`, never on message text.
 * Every refusal from the validate-and-append transaction carries the check
 * that failed, in the order the design fixes: grant → policy → version/hash.
 */

export type CoreErrorCode =
  | 'GRANT_REFUSED'
  | 'POLICY_DENIED'
  | 'PATCH_STALE'
  | 'PATCH_SUPERSEDED'
  | 'UNKNOWN_TARGET'
  | 'INVALID_TRANSITION'
  | 'STALE_INPUTS'
  | 'TOMBSTONED_TARGET'
  | 'INGRESS_TARGET_DENIED';

export class CoreError extends Error {
  readonly code: CoreErrorCode;
  /** Structured detail for UI surfaces (what changed, current versions). */
  readonly detail: Record<string, unknown>;

  constructor(code: CoreErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CoreError';
    this.code = code;
    this.detail = detail;
  }
}

export function isCoreError(e: unknown, code: CoreErrorCode): e is CoreError {
  return e instanceof CoreError && e.code === code;
}
