export function resolveOperation(input: Record<string, unknown>): string {
  const present = (v: unknown): boolean => v != null && v !== '' && !(Array.isArray(v) && !v.length);
  const has = (...keys: string[]): boolean => keys.some((k) => present(input[k]));
  const all = (...keys: string[]): boolean => keys.every((k) => present(input[k]));

  if (has('documentId')) return 'get-document';
  if (has('esgScores')) return 'get-esg-scores';
  if (has('symbol') && has('filters')) return 'get-analyst-estimates';
  if (has('symbol')) return 'get-analyst-estimates';
  if (has('strategies')) return has('estimatedSavings') ? 'tax-optimization' : 'create-plan';
  if (has('planId')) return 'update-plan';
  if (has('assumptions')) return 'run-projection';
  if (has('scenarios')) return 'scenario-comparison';
  if (has('estateTaxExposure')) return 'estate-analysis';
  if (has('readinessScore', 'gap', 'recommendations')) return 'retirement-readiness';
  if (has('goals')) return 'goal-tracking';
  if (has('alerts')) return 'monitor-alerts';
  if (has('earningsCalendar')) return 'get-earnings-calendar';
  if (has('query', 'searchType', 'freshness', 'documents')) return 'search';
  return 'search';
}
