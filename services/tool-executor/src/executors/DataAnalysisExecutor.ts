export type {
  DataAnalysisType,
  ColumnType,
  DataAnalysisOptions,
  NumericStats,
  CategoricalStats,
  ColumnSummary,
  TrendResult,
  CorrelationPair,
  HistogramBin,
  DistributionResult,
  DataAnalysisSummary,
  DataAnalysisResult,
} from './data-analysis-executor/types';
export { DataAnalysisExecutor } from './data-analysis-executor/DataAnalysisExecutor';

/**
 * The DataAnalysisExecutor implementation has been split into focused modules
 * under `data-analysis-executor/`:
 * `types` (public option/result shapes), `parsing` (CSV/JSON dataset loading),
 * `statistics` (type inference + descriptive stats + least-squares/Pearson/
 * skewness/histogram math), `output` (column summaries, insights and the
 * trend/correlation/distribution builders), and `DataAnalysisExecutor` (the
 * dispatch-facing execute() orchestrator). This file re-exports the same class
 * and names so existing imports are unchanged.
 */
