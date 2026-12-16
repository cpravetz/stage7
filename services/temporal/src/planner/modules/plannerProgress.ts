import { PlannerLocus } from './plannerTypes';

export interface PlannerProgress {
  attempt: number;
  status: 'retrying' | 'rejected';
  reason: string;
  transient: boolean;
  locus?: string;
}

export type PlannerProgressReporter = (progress: PlannerProgress) => Promise<void>;

export class LocusFailureTracker {
  private readonly failures = new Map<string, { count: number; lastSummary: string }>();

  static key(locus: PlannerLocus): string {
    if (locus.kind === 'task') return `task:${locus.taskId}`;
    if (locus.kind === 'phase') return `phase:${locus.phaseId}`;
    return 'plan';
  }

  get(locus: PlannerLocus): { count: number; lastSummary: string } {
    return this.failures.get(LocusFailureTracker.key(locus)) ?? { count: 0, lastSummary: '' };
  }

  recordFailure(locus: PlannerLocus, summary: string): void {
    const key = LocusFailureTracker.key(locus);
    const current = this.failures.get(key);
    this.failures.set(key, { count: (current?.count ?? 0) + 1, lastSummary: summary });
  }

  recordSuccess(locus: PlannerLocus): void {
    this.failures.delete(LocusFailureTracker.key(locus));
  }

  stuck(): Array<{ key: string; count: number; lastSummary: string }> {
    return [...this.failures.entries()]
      .filter(([, value]) => value.count > 0)
      .map(([key, value]) => ({ key, count: value.count, lastSummary: value.lastSummary }));
  }
}

export function truncateForLog(value: unknown, max = 240): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function truncateLongStrings(value: unknown, max = 4000): unknown {
  if (typeof value === 'string') return value.length > max ? value.slice(0, max) : value;
  if (Array.isArray(value)) return value.map((entry) => truncateLongStrings(entry, max));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = truncateLongStrings(entry, max);
    }
    return out;
  }
  return value;
}

export function locusLabel(locus: PlannerLocus): string {
  if (locus.kind === 'task') return `task ${locus.taskId}`;
  if (locus.kind === 'phase') return `phase ${locus.phaseId}`;
  return 'plan';
}
