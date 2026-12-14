export const MAX_TRANSIENT_BRAIN_RETRIES = 3;
/** Consecutive empty completions tolerated before the planner gives up. */
export const MAX_CONSECUTIVE_EMPTY_PLANNER_COMPLETIONS = 3;
/** Amendment task ids minted by phase recovery; the planner must never mint them. */
export const RESERVED_AMENDMENT_PREFIX = '-amendment-';

export type PlannerLocus =
  | { kind: 'task'; taskId: string }
  | { kind: 'phase'; phaseId: string }
  | { kind: 'plan' };

/** A single, structured plan-validation issue tied to the part of the plan that must change. */
export interface PlannerIssue {
  locus: PlannerLocus;
  path: PropertyKey[];
  message: string;
}

export interface PlannerFieldRepair {
  path: PropertyKey[];
  expectedType: string;
  receivedType: string;
  currentValue: unknown;
}

/** The deterministic result of classifying a set of schema issues: mechanical coercions that
 *  need no Brain round trip, plus the narrowest single-field repair to ask the Brain for when a
 *  value cannot be coerced locally. */
export interface FieldIssueClassification {
  coercions: Array<{ path: PropertyKey[]; replacement: unknown }>;
  fieldRepair?: PlannerFieldRepair;
}
