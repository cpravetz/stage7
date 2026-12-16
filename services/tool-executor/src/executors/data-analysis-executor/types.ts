export type DataAnalysisType = 'summary' | 'trend' | 'correlation' | 'distribution';
export type ColumnType = 'number' | 'date' | 'string' | 'bool';

export interface DataAnalysisOptions {
  dataset: string | Array<Record<string, unknown>>;
  analysisType?: DataAnalysisType;
  /** Column used as the independent variable for `trend`. Defaults to the first date/number column. */
  xColumn?: string;
  /** Column used as the dependent variable for `trend`. Defaults to the first remaining numeric column. */
  yColumn?: string;
  /** Column to describe for `distribution`. Defaults to the first numeric column. */
  targetColumn?: string;
  topValuesLimit?: number;
}

export interface NumericStats {
  count: number;
  nullCount: number;
  mean: number | null;
  median: number | null;
  min: number | null;
  max: number | null;
  stddev: number | null;
  p25: number | null;
  p75: number | null;
}

export interface CategoricalStats {
  count: number;
  nullCount: number;
  distinctCount: number;
  topValues: Array<{ value: string; count: number }>;
}

export interface ColumnSummary {
  name: string;
  type: ColumnType;
  numeric?: NumericStats;
  categorical?: CategoricalStats;
}

export interface TrendResult {
  xColumn: string;
  yColumn: string;
  slope: number;
  intercept: number;
  rSquared: number;
  direction: 'increasing' | 'decreasing' | 'flat';
  points: number;
}

export interface CorrelationPair {
  columnA: string;
  columnB: string;
  coefficient: number;
  strength: 'strong' | 'moderate' | 'weak';
}

export interface HistogramBin {
  min: number;
  max: number;
  count: number;
}

export interface DistributionResult {
  column: string;
  binCount: number;
  binningMethod: 'freedman-diaconis' | 'sturges';
  bins: HistogramBin[];
  skewness: number | null;
  skewnessInterpretation: string;
}

export interface DataAnalysisSummary {
  columns: ColumnSummary[];
  trend?: TrendResult;
  correlations?: CorrelationPair[];
  skippedCorrelations?: string[];
  distribution?: DistributionResult;
}

export interface DataAnalysisResult {
  success: boolean;
  summary?: DataAnalysisSummary;
  insights: string[];
  analysisType: DataAnalysisType;
  rowCount: number;
  columnCount: number;
  error?: string;
}

export type Row = Record<string, unknown>;
