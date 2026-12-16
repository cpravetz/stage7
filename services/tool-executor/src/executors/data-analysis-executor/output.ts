import type {
  ColumnType,
  ColumnSummary,
  DataAnalysisOptions,
  DistributionResult,
  CorrelationPair,
  TrendResult,
  Row,
} from './types';
import { AnalysisError } from './parsing';
import {
  inferColumnType,
  numericStats,
  categoricalStats,
  toNumber,
  toDateMs,
  leastSquares,
  pearson,
  sampleSkewness,
  buildHistogram,
  describeSkewness,
  strengthOf,
  round,
} from './statistics';

export interface ColumnContext {
  columns: string[];
  types: Map<string, ColumnType>;
  rawByColumn: Map<string, unknown[]>;
  columnSummaries: ColumnSummary[];
  numericColumns: string[];
  dateColumns: string[];
}

export function collectColumns(rows: Row[]): string[] {
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
    }
  }
  return columns;
}

export function columnValues(rows: Row[], column: string): unknown[] {
  return rows.map((row) => row[column]);
}

export function numericColumnNames(columns: string[], types: Map<string, ColumnType>): string[] {
  return columns.filter((c) => types.get(c) === 'number');
}

export function analyzeColumns(rows: Row[], topLimit: number): ColumnContext {
  const columns = collectColumns(rows);
  const rawByColumn = new Map<string, unknown[]>();
  const types = new Map<string, ColumnType>();
  const columnSummaries: ColumnSummary[] = [];

  for (const column of columns) {
    const values = columnValues(rows, column);
    rawByColumn.set(column, values);
    const type = inferColumnType(values);
    types.set(column, type);
    const summary: ColumnSummary = { name: column, type };
    if (type === 'number' || type === 'date') {
      summary.numeric = numericStats(type === 'date' ? values.map((v) => toDateMs(v)) : values);
    } else {
      summary.categorical = categoricalStats(values, topLimit);
    }
    columnSummaries.push(summary);
  }

  return {
    columns,
    types,
    rawByColumn,
    columnSummaries,
    numericColumns: numericColumnNames(columns, types),
    dateColumns: columns.filter((c) => types.get(c) === 'date'),
  };
}

export function columnInsights(columnSummaries: ColumnSummary[]): string[] {
  const insights: string[] = [];
  for (const cs of columnSummaries) {
    if (cs.type === 'number' && cs.numeric) {
      const n = cs.numeric;
      insights.push(
        `${cs.name} is numeric: mean ${round(n.mean as number)}, median ${round(n.median as number)}, min ${round(n.min as number)}, max ${round(n.max as number)}, stddev ${n.stddev === null ? 'n/a' : round(n.stddev)}, ${n.nullCount} missing value${n.nullCount === 1 ? '' : 's'}.`
      );
      if (n.stddev === null && n.count > 0) {
        insights.push(`${cs.name} has fewer than two numeric values, so its standard deviation is undefined.`);
      }
    } else if (cs.categorical) {
      const c = cs.categorical;
      const top = c.topValues.slice(0, 3).map((t) => `${t.value} (${t.count})`).join(', ');
      insights.push(`${cs.name} is ${cs.type}: ${c.distinctCount} distinct value${c.distinctCount === 1 ? '' : 's'}${top ? `, most common: ${top}` : ''}${c.nullCount ? `, ${c.nullCount} missing` : ''}.`);
    }
  }
  return insights;
}

export interface TrendOutcome {
  trend: TrendResult;
  insights: string[];
}

export function buildTrendAnalysis(
  rows: Row[],
  rawByColumn: Map<string, unknown[]>,
  types: Map<string, ColumnType>,
  columns: string[],
  dateColumns: string[],
  numericColumns: string[],
  options: DataAnalysisOptions,
): TrendOutcome {
  let xColumn = options.xColumn;
  let yColumn = options.yColumn;
  if (!yColumn) {
    yColumn = numericColumns[0];
  }
  if (!xColumn) {
    const candidates = [...dateColumns, ...numericColumns].filter((c) => c !== yColumn);
    xColumn = candidates[0];
  }
  if (!yColumn || !xColumn) {
    throw new AnalysisError('Trend analysis requires at least one numeric column; specify xColumn and yColumn');
  }
  if (!columns.includes(xColumn) || !columns.includes(yColumn)) {
    throw new AnalysisError(`Unknown column: ${!columns.includes(xColumn) ? xColumn : yColumn}`);
  }
  if (xColumn === yColumn) {
    throw new AnalysisError('xColumn and yColumn must be different');
  }

  const pairs: Array<{ x: number; y: number }> = [];
  const xs: number[] = [];
  const ys: number[] = [];
  const rawX = rawByColumn.get(xColumn) as unknown[];
  const rawY = rawByColumn.get(yColumn) as unknown[];
  for (let i = 0; i < rows.length; i++) {
    const xv = types.get(xColumn) === 'date' ? toDateMs(rawX[i]) : toNumber(rawX[i]);
    const yv = types.get(yColumn) === 'date' ? toDateMs(rawY[i]) : toNumber(rawY[i]);
    if (xv === null || yv === null) continue;
    pairs.push({ x: xv, y: yv });
    xs.push(xv);
    ys.push(yv);
  }
  if (pairs.length < 2) {
    throw new AnalysisError('Trend analysis needs at least two rows with numeric values in both columns');
  }

  const { slope, intercept, rSquared } = leastSquares(xs, ys);
  const scaleX = Math.max(...xs) - Math.min(...xs);
  const direction: TrendResult['direction'] =
    scaleX === 0 ? 'flat' : slope > 0 ? 'increasing' : slope < 0 ? 'decreasing' : 'flat';
  const trend: TrendResult = { xColumn, yColumn, slope: round(slope, 6), intercept: round(intercept, 6), rSquared: round(rSquared, 6), direction, points: pairs.length };

  const perPeriod = pairs.length > 1 ? Math.abs(slope * (scaleX / (pairs.length - 1))) : 0;
  const strength = rSquared >= 0.7 ? 'strong' : rSquared >= 0.4 ? 'moderate' : 'weak';
  const insights: string[] = [
    `${yColumn} shows a ${direction} ${strength} trend against ${xColumn}: slope ${round(slope, 4)} per ${xColumn} unit, r² = ${round(rSquared, 4)}, intercept ${round(intercept, 4)}.`,
    `${yColumn} changes by about ${round(perPeriod, 4)} per consecutive observation across ${pairs.length} usable rows.`,
  ];
  return { trend, insights };
}

export interface CorrelationOutcome {
  pairs: CorrelationPair[];
  skipped: string[];
  insights: string[];
}

export function buildCorrelationAnalysis(
  rows: Row[],
  rawByColumn: Map<string, unknown[]>,
  numericColumns: string[],
): CorrelationOutcome {
  if (numericColumns.length < 2) {
    throw new AnalysisError('Correlation requires at least two numeric columns');
  }
  const pairs: CorrelationPair[] = [];
  const skipped: string[] = [];
  for (let i = 0; i < numericColumns.length; i++) {
    for (let j = i + 1; j < numericColumns.length; j++) {
      const a = numericColumns[i];
      const b = numericColumns[j];
      const rawA = rawByColumn.get(a) as unknown[];
      const rawB = rawByColumn.get(b) as unknown[];
      const xs: number[] = [];
      const ys: number[] = [];
      for (let r = 0; r < rows.length; r++) {
        const av = toNumber(rawA[r]);
        const bv = toNumber(rawB[r]);
        if (av === null || bv === null) continue;
        xs.push(av);
        ys.push(bv);
      }
      const r = pearson(xs, ys);
      if (r === null) {
        skipped.push(`${a} vs ${b}`);
        continue;
      }
      pairs.push({ columnA: a, columnB: b, coefficient: round(r, 6), strength: strengthOf(r) });
    }
  }
  const insights: string[] = [];
  if (pairs.length === 0) {
    insights.push('No variable pairs could be correlated; every candidate column is constant.');
  }
  for (const pair of pairs) {
    insights.push(
      `${pair.columnA} and ${pair.columnB} have a ${pair.strength} ${pair.coefficient >= 0 ? 'positive' : 'negative'} correlation (Pearson r = ${round(pair.coefficient, 4)}).`
    );
  }
  for (const skip of skipped) {
    insights.push(`Skipped correlation ${skip} because at least one column is constant (zero variance).`);
  }
  return { pairs, skipped, insights };
}

export interface DistributionOutcome {
  distribution: DistributionResult;
  insights: string[];
}

export function buildDistributionAnalysis(
  rows: Row[],
  rawByColumn: Map<string, unknown[]>,
  columns: string[],
  numericColumns: string[],
  options: DataAnalysisOptions,
): DistributionOutcome {
  const column = options.targetColumn || numericColumns[0];
  if (!column) {
    throw new AnalysisError('Distribution analysis requires at least one numeric column; specify targetColumn');
  }
  if (!columns.includes(column)) {
    throw new AnalysisError(`Unknown column '${column}'`);
  }
  const raw = rawByColumn.get(column) as unknown[];
  const values = raw.map(toNumber).filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (values.length === 0) {
    throw new AnalysisError(`Column '${column}' has no numeric values to bin`);
  }
  const { bins, method } = buildHistogram(values);
  const skewness = sampleSkewness(values);
  const interpretation = describeSkewness(skewness);
  const distribution: DistributionResult = {
    column,
    binCount: bins.length,
    binningMethod: method,
    bins,
    skewness: skewness === null ? null : round(skewness, 6),
    skewnessInterpretation: interpretation,
  };
  const busiest = [...bins].sort((a, b) => b.count - a.count)[0];
  const insights: string[] = [
    `${column} spans ${round(values[0])} to ${round(values[values.length - 1])} with ${bins.length} ${method} bins; the busiest bin is ${busiest.min}–${busiest.max} (${busiest.count} value${busiest.count === 1 ? '' : 's'}).`,
    `${column} skewness is ${skewness === null ? 'not computable' : round(skewness, 4)}: ${interpretation}`,
  ];
  return { distribution, insights };
}
