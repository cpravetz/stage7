// @ts-nocheck

import { createDeclarativeCodeSkill } from '../../../adk/code-skill-factory';
import { ANALYTICS_CONFIG_SCHEMA, ANALYTICS_INPUT_SCHEMA, ANALYTICS_OUTPUT_SCHEMA } from '../analytics-contract';
import { ANALYTICS_PREAMBLE } from './analytics-preamble';
import {
  VALID_MODES,
  buildOutput,
  buildReadLocalStore,
  buildReadWarehouseConfig,
  buildBuildQuery,
  buildConnectorFromConfig,
  buildFetchWarehouse,
  buildInsightFor,
  getAvailableMetrics,
  validateMode,
  validateMetricRequired,
  validateQueryRequired,
  validateMetricExists,
  buildNotConnectedOutput,
  buildDryRunOutput,
  buildQueryOutput,
  buildInsightErrorOutput,
  determineSource,
  buildFinalOutput,
  buildErrorOutput,
  saveMetricsHistory,
  saveInsightHistory,
} from './analytics-helpers';

declare function buildOutputEnvelope(ctx: any, modeValue: string, sourceValue: string, warehouseValue: any, connectorValue: any, dataValue: any, errorValue: any, noteValue: any): Record<string, any>;
declare function readLocalMetricsStore(ctx: any): { metrics: string[]; data: any[] };
declare function readWarehouseConfiguration(ctx: any): { endpoint: string; apiKey: string; provider: string; database: string; warehouse: string; queryTimeoutMs: number };
declare function buildAnalyticsQuery(input: any, metric: string, period: string): string;
declare function resolveConnectorConfig(input: any, endpoint: string, apiKey: string, readConfig: () => any): any;
declare function fetchAnalyticsWarehouse(args: any): Promise<any>;
declare function buildMetricInsight(rows: any[], analysisMode: string, metric: string, period: string, timeframe: string): any;

export const ANALYTICS_SCHEDULED_TREND_MONITOR = createDeclarativeCodeSkill({
  id: 'analytics-scheduled-trend-monitor',
  isSkill: true,
  name: 'Scheduled Trend Monitor',
  description: 'Runs periodic grounded trend analysis on warehouse or local business metrics on a schedule. Detects trends, anomalies, and statistical signals over time windows.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: ANALYTICS_INPUT_SCHEMA,
  outputSchema: ANALYTICS_OUTPUT_SCHEMA,
  triggers: [
    { kind: 'schedule', cadence: 'daily' },
  ],
  manifest: {
    configSchema: ANALYTICS_CONFIG_SCHEMA,
    timeoutMs: 120000
  },
  preamble: ANALYTICS_PREAMBLE,
  handler: async function handler(input, ctx) {
    const mode = input.mode || 'report';
    const metric = input.metric || input.dataset || '';
    const period = input.period || '30d';
    const timeframe = input.timeframe || '30d';
    const sourceMode = input.sourceMode || 'auto';
    const dryRun = input.dryRun === true;
    const endpoint = input.endpointUrl || String(ctx.config?.endpointUrl || '');
    const apiKey = (ctx.getCredential ? ctx.getCredential('apiKey') : undefined) || '';

    const output = buildOutput(ctx);
    const readLocalStore = buildReadLocalStore(ctx);
    const readWarehouseConfig = buildReadWarehouseConfig(ctx);
    const buildQuery = buildBuildQuery(input, metric, period);
    const connectorFromConfig = buildConnectorFromConfig(input, endpoint, apiKey, readWarehouseConfig);
    const fetchWarehouse = buildFetchWarehouse(input, ctx, dryRun, metric, mode, endpoint, apiKey, buildQuery, connectorFromConfig);
    const insightFor = buildInsightFor(metric, period, timeframe);

    try {
      const modeError = validateMode(mode);
      if (modeError) {
        return output('error', 'not-connected', false, 'not-configured', {}, modeError, null);
      }

      const localStore = readLocalStore();
      const availableMetrics = getAvailableMetrics(localStore);

      const metricError = validateMetricRequired(mode, metric, output);
      if (metricError) return metricError;

      const queryError = validateQueryRequired(mode, input, metric, output);
      if (queryError) return queryError;

      const existsError = validateMetricExists(mode, sourceMode, metric, availableMetrics, output);
      if (existsError) return existsError;

      const warehouseRequested = sourceMode !== 'local';
      const warehouse = warehouseRequested ? await fetchWarehouse() : { connected: false, status: 'not-executed', rows: [], query: buildQuery(), connector: connectorFromConfig() };

      saveMetricsHistory(ctx, warehouse, metric, mode);

      const warehouseRows = warehouse.rows || [];
      const localRows = localStore.data || [];
      const useWarehouse = warehouse.connected && warehouseRows.length > 0;
      const rows = useWarehouse ? warehouseRows : localRows;

      if (!rows.length) {
        return buildNotConnectedOutput(output, warehouse, availableMetrics);
      }

      if (dryRun) {
        return buildDryRunOutput(output, warehouse, input, metric, mode, sourceMode);
      }

      if (mode === 'query') {
        return buildQueryOutput(output, useWarehouse, warehouse, rows, buildQuery);
      }

      const insight = insightFor(rows, mode);
      if (!insight) {
        return buildInsightErrorOutput(output, warehouse, metric, availableMetrics);
      }

      const source = determineSource(useWarehouse, warehouseRequested, warehouse);

      saveInsightHistory(ctx, insight, metric, mode, source);

      return buildFinalOutput(output, useWarehouse, source, warehouse, insight);
    } catch (error) {
      return buildErrorOutput(output, error);
    }
  }
});