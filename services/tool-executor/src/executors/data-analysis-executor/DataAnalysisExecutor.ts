import { logger } from '@stage7/shared';
import { ToolCredentials, CredentialProvider } from '../../services/CredentialProvider';
import type { DataAnalysisOptions, DataAnalysisResult, Row } from './types';
import { parseDataset } from './parsing';
import {
  analyzeColumns,
  columnInsights,
  buildTrendAnalysis,
  buildCorrelationAnalysis,
  buildDistributionAnalysis,
} from './output';

export class DataAnalysisExecutor {
  private credentialProvider = CredentialProvider;

  async execute(options: DataAnalysisOptions, _credentials: ToolCredentials): Promise<DataAnalysisResult> {
    const analysisType: DataAnalysisOptions['analysisType'] = options.analysisType || 'summary';
    logger.info({ analysisType }, 'Data analysis started');

    if (!['summary', 'trend', 'correlation', 'distribution'].includes(analysisType)) {
      return { success: false, insights: [], analysisType, rowCount: 0, columnCount: 0, error: `Unsupported analysisType '${String(analysisType)}'` };
    }

    let rows: Row[];
    try {
      rows = parseDataset(options.dataset);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.warn({ analysisType, error }, 'Data analysis failed to parse the dataset');
      return { success: false, insights: [], analysisType, rowCount: 0, columnCount: 0, error };
    }

    if (rows.length === 0) {
      return { success: false, insights: [], analysisType, rowCount: 0, columnCount: 0, error: 'Dataset contains no rows' };
    }

    const topLimit = typeof options.topValuesLimit === 'number' && options.topValuesLimit > 0 ? options.topValuesLimit : 5;
    const context = analyzeColumns(rows, topLimit);
    const { columns, types, rawByColumn, columnSummaries, numericColumns, dateColumns } = context;
    if (columns.length === 0) {
      return { success: false, insights: [], analysisType, rowCount: rows.length, columnCount: 0, error: 'Dataset contains no columns' };
    }

    const summary: DataAnalysisResult['summary'] = { columns: columnSummaries };
    const insights: string[] = [];

    insights.push(`Dataset has ${rows.length} row${rows.length === 1 ? '' : 's'} and ${columns.length} column${columns.length === 1 ? '' : 's'}: ${columns.join(', ')}.`);
    insights.push(...columnInsights(columnSummaries));

    try {
      if (analysisType === 'trend') {
        const { trend, insights: trendInsights } = buildTrendAnalysis(rows, rawByColumn, types, columns, dateColumns, numericColumns, options);
        summary.trend = trend;
        insights.push(...trendInsights);
      }
      if (analysisType === 'correlation') {
        const { pairs, skipped, insights: correlationInsights } = buildCorrelationAnalysis(rows, rawByColumn, numericColumns);
        summary.correlations = pairs;
        summary.skippedCorrelations = skipped;
        insights.push(...correlationInsights);
      }
      if (analysisType === 'distribution') {
        const { distribution, insights: distributionInsights } = buildDistributionAnalysis(rows, rawByColumn, columns, numericColumns, options);
        summary.distribution = distribution;
        insights.push(...distributionInsights);
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.warn({ analysisType, error }, 'Data analysis step failed');
      return { success: false, insights, analysisType, rowCount: rows.length, columnCount: columns.length, error };
    }

    logger.info({ analysisType, rowCount: rows.length, columnCount: columns.length }, 'Data analysis completed');
    return { success: true, summary, insights, analysisType, rowCount: rows.length, columnCount: columns.length };
  }
}
