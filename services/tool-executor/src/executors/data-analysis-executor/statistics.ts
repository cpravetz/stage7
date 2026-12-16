import type { ColumnType, NumericStats, CategoricalStats, HistogramBin } from './types';
import { isNullish, NULLISH, TRUE_VALUES, FALSE_VALUES, DATE_PATTERN, AnalysisError } from './parsing';

export function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '' || NULLISH.has(trimmed.toLowerCase())) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.getTime();
  return null;
}

export function toDateMs(value: unknown): number | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || NULLISH.has(trimmed.toLowerCase())) return null;
  if (!DATE_PATTERN.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : ms;
}

export function toBool(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value !== 'string') return null;
  const lowered = value.trim().toLowerCase();
  if (TRUE_VALUES.has(lowered)) return true;
  if (FALSE_VALUES.has(lowered)) return false;
  return null;
}

export function inferColumnType(values: unknown[]): ColumnType {
  const present = values.filter((v) => !isNullish(v));
  if (present.length === 0) return 'string';

  if (present.every((v) => toBool(v) !== null)) {
    // Only call it a bool when at least one value is a genuine boolean or a
    // true/false word; numeric 0/1 columns stay numbers.
    const hasBooleanish = present.some((v) => typeof v === 'boolean' || (typeof v === 'string' && /^(true|false|yes|no|y|n)$/i.test(v.trim())));
    if (hasBooleanish) return 'bool';
  }
  if (present.every((v) => toNumber(v) !== null)) return 'number';
  if (present.every((v) => toDateMs(v) !== null)) return 'date';
  return 'string';
}

export function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** Sample standard deviation (n - 1). Returns null when undefined (n < 2). */
export function sampleStddev(values: number[]): number | null {
  if (values.length < 2) return null;
  const m = mean(values);
  const variance = values.reduce((acc, v) => acc + (v - m) * (v - m), 0) / (values.length - 1);
  return Math.sqrt(variance);
}

export function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (pos - lower);
}

export function numericStats(values: unknown[]): NumericStats {
  const numbers = values.map(toNumber).filter((v): v is number => v !== null);
  const sorted = [...numbers].sort((a, b) => a - b);
  return {
    count: numbers.length,
    nullCount: values.length - numbers.length,
    mean: numbers.length > 0 ? mean(numbers) : null,
    median: numbers.length > 0 ? median(numbers) : null,
    min: numbers.length > 0 ? sorted[0] : null,
    max: numbers.length > 0 ? sorted[sorted.length - 1] : null,
    stddev: sampleStddev(numbers),
    p25: quantile(sorted, 0.25),
    p75: quantile(sorted, 0.75),
  };
}

export function categoricalStats(values: unknown[], topLimit: number): CategoricalStats {
  const counts = new Map<string, number>();
  let nullCount = 0;
  for (const value of values) {
    if (isNullish(value)) {
      nullCount++;
      continue;
    }
    const key = value instanceof Date ? value.toISOString() : String(value);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const topValues = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, Math.max(1, topLimit))
    .map(([value, count]) => ({ value, count }));
  return { count: values.length - nullCount, nullCount, distinctCount: counts.size, topValues };
}

export function round(value: number, digits = 4): number {
  const factor = Math.pow(10, digits);
  return Math.round(value * factor) / factor;
}

export function leastSquares(xs: number[], ys: number[]): { slope: number; intercept: number; rSquared: number } {
  const n = xs.length;
  const meanX = mean(xs);
  const meanY = mean(ys);
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  if (sxx === 0) {
    throw new AnalysisError('Cannot compute a trend: the independent variable is constant');
  }
  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  const rSquared = syy === 0 ? 1 : (sxy * sxy) / (sxx * syy);
  return { slope, intercept, rSquared };
}

export function pearson(xs: number[], ys: number[]): number | null {
  const n = xs.length;
  if (n < 2) return null;
  const meanX = mean(xs);
  const meanY = mean(ys);
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  if (sxx === 0 || syy === 0) return null; // constant column
  return sxy / Math.sqrt(sxx * syy);
}

export function sampleSkewness(values: number[]): number | null {
  const n = values.length;
  if (n < 3) return null;
  const m = mean(values);
  const m2 = values.reduce((acc, v) => acc + Math.pow(v - m, 2), 0) / n;
  if (m2 === 0) return null;
  const m3 = values.reduce((acc, v) => acc + Math.pow(v - m, 3), 0) / n;
  const g1 = m3 / Math.pow(m2, 1.5);
  // Adjust for sample bias (the standard G1 correction factor).
  return Math.sqrt((n * (n - 1))) / (n - 2) * g1;
}

export function buildHistogram(sortedValues: number[]): { bins: HistogramBin[]; method: 'freedman-diaconis' | 'sturges' } {
  const n = sortedValues.length;
  const min = sortedValues[0];
  const max = sortedValues[n - 1];

  if (min === max) {
    return { bins: [{ min, max, count: n }], method: 'sturges' };
  }

  const sturges = Math.ceil(Math.log2(n) + 1);
  let binCount = sturges;
  let method: 'freedman-diaconis' | 'sturges' = 'sturges';

  const q1 = quantile(sortedValues, 0.25) as number;
  const q3 = quantile(sortedValues, 0.75) as number;
  const iqr = q3 - q1;
  if (iqr > 0) {
    const width = (2 * iqr) / Math.cbrt(n);
    if (width > 0) {
      const fd = Math.ceil((max - min) / width);
      if (fd >= 1 && fd <= 200) {
        binCount = fd;
        method = 'freedman-diaconis';
      }
    }
  }

  binCount = Math.min(Math.max(binCount, 1), 200);
  const binWidth = (max - min) / binCount;
  const bins: HistogramBin[] = [];
  for (let i = 0; i < binCount; i++) {
    const lo = min + i * binWidth;
    const hi = i === binCount - 1 ? max : min + (i + 1) * binWidth;
    bins.push({ min: round(lo), max: round(hi), count: 0 });
  }
  for (const value of sortedValues) {
    let index = Math.floor((value - min) / binWidth);
    if (index >= binCount) index = binCount - 1;
    if (index < 0) index = 0;
    bins[index].count++;
  }
  return { bins, method };
}

export function describeSkewness(skew: number | null): string {
  if (skew === null) return 'Insufficient data to measure skewness.';
  if (Math.abs(skew) < 0.5) return 'Roughly symmetric.';
  if (Math.abs(skew) < 1) return skew > 0 ? 'Moderately right-skewed.' : 'Moderately left-skewed.';
  return skew > 0 ? 'Strongly right-skewed (long tail towards high values).' : 'Strongly left-skewed (long tail towards low values).';
}

export function strengthOf(r: number): 'strong' | 'moderate' | 'weak' {
  const a = Math.abs(r);
  if (a >= 0.7) return 'strong';
  if (a >= 0.4) return 'moderate';
  return 'weak';
}
