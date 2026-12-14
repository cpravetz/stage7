import type { PlannerFieldRepair, FieldIssueClassification } from './plannerTypes';

function getValueAtPath(value: unknown, path: PropertyKey[]): unknown {
  return path.reduce<unknown>((current, key) => {
    if (current === null || typeof current !== 'object') return undefined;
    return (current as Record<PropertyKey, unknown>)[key];
  }, value);
}

function valueType(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Zod v4 reports a wrong type as an issue with `code === 'invalid_type'` and an `expected`
 * field (`received` was dropped in v4; the actual value is read from the plan). Returns the
 * expected type string when the issue is a repairable type mismatch, else undefined.
 */
export function invalidTypeExpected(issue: { code?: string; expected?: unknown }): string | undefined {
  return issue.code === 'invalid_type' && typeof issue.expected === 'string' ? issue.expected : undefined;
}

export const COERCION_FAILED = Symbol('coercion-failed');

/** Mechanical coercion of a single value to the type the schema expected, or COERCION_FAILED. */
export function coerceValue(expectedType: string, currentValue: unknown): unknown | typeof COERCION_FAILED {
  const expected = expectedType.toLowerCase();
  if (expected === 'string' && currentValue && typeof currentValue === 'object' && !Array.isArray(currentValue)) {
    const obj = currentValue as Record<string, unknown>;
    for (const key of ['name', 'title', 'id', 'value', 'text', 'content', 'summary']) {
      if (typeof obj[key] === 'string' && (obj[key] as string).trim().length > 0) return obj[key];
    }
    return COERCION_FAILED;
  }
  if (expected.startsWith('array') && currentValue && typeof currentValue === 'object' && !Array.isArray(currentValue)) {
    return [currentValue];
  }
  if (expected === 'string' && (typeof currentValue === 'number' || typeof currentValue === 'boolean')) {
    return String(currentValue);
  }
  if (expected === 'string' && (currentValue === null || currentValue === undefined)) {
    return '';
  }
  return COERCION_FAILED;
}

/**
 * Single classifier for planner schema issues (replaces the old findPlannerFieldRepair /
 * tryLocalFieldFix pair). It returns every mechanical coercion that can be applied without the
 * Brain, plus the narrowest single-field repair to ask for when a value cannot be coerced.
 *
 * Coercions cover: object -> string (via a common string property), single object -> array,
 * number/boolean -> string, null/undefined -> ''. Nested graded values (a numeric path element
 * such as a deliverable name) are never guessed from an object, except the expectedArtifacts
 * object -> filename extraction, which is safe and avoids a wasteful round trip.
 */
export function classifyFieldIssues(
  issues: Array<{ code?: string; expected?: unknown; path: PropertyKey[] }>,
  plan: unknown,
): FieldIssueClassification {
  const coercions: Array<{ path: PropertyKey[]; replacement: unknown }> = [];
  let fieldRepair: PlannerFieldRepair | undefined;
  for (const issue of issues) {
    const expectedType = invalidTypeExpected(issue);
    if (!expectedType || issue.path.length < 2) continue;
    const currentValue = getValueAtPath(plan, issue.path);
    const receivedType = valueType(currentValue);
    const isArtifactElement =
      issue.path.length >= 3 &&
      issue.path[issue.path.length - 2] === 'expectedArtifacts' &&
      typeof issue.path[issue.path.length - 1] === 'number';
    const hasNumericSegment = issue.path.some((part) => typeof part === 'number');

    const replacement = coerceValue(expectedType, currentValue);
    if (replacement !== COERCION_FAILED) {
      // Nested element values are graded deliverables and must not be guessed, except the
      // expectedArtifacts object -> filename extraction which reads an explicit name field.
      if (!hasNumericSegment || isArtifactElement) {
        coercions.push({ path: issue.path, replacement });
        continue;
      }
    }
    // Not coercible here: remember the first one as the narrow Brain field-repair target.
    fieldRepair ??= { path: issue.path, expectedType, receivedType, currentValue };
  }
  return { coercions, fieldRepair };
}

export function plannerFieldRepairPrompt(repair: PlannerFieldRepair): string {
  const path = repair.path.map((part, index) =>
    typeof part === 'number' ? `[${part}]` : `${index === 0 ? '' : '.'}${String(part)}`,
  ).join('');
  const serializedValue = JSON.stringify(repair.currentValue);
  const currentValue = serializedValue === undefined ? 'undefined' : serializedValue.slice(0, 2_000);
  const isArtifactElement = repair.path.length >= 3 && repair.path[repair.path.length - 2] === 'expectedArtifacts' && typeof repair.path[repair.path.length - 1] === 'number';
  const hint = isArtifactElement
    ? ' The value must be a plain filename string (for example "plan_summary.md"), not an object. If the given object has a name/filename/path field, return just that string.'
    : '';
  return `Give me a ${repair.expectedType} for ${path}, but you gave me a ${repair.receivedType}: ${currentValue}.${hint} Return only the replacement value as valid JSON.`;
}
