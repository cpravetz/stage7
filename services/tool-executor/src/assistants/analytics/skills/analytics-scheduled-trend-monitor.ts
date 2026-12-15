// @ts-nocheck

import { createDeclarativeCodeSkill } from '../../../adk/code-skill-factory';
import { ANALYTICS_CONFIG_SCHEMA, ANALYTICS_INPUT_SCHEMA, ANALYTICS_OUTPUT_SCHEMA } from '../analytics-contract';
import { ANALYTICS_PREAMBLE } from './analytics-preamble';

declare function buildOutputEnvelope(ctx: any, modeValue: string, sourceValue: string, warehouseValue: any, connectorValue: any, dataValue: any, errorValue: any, noteValue: any): Record<string, any>;
declare function readLocalMetricsStore(ctx: any): { metrics: string[]; data: any[] };
declare function readWarehouseConfiguration(ctx: any): { endpoint: string; apiKey: string; provider: string; database: string; warehouse: string; queryTimeoutMs: number };
declare function buildAnalyticsQuery(input: any, metric: string, period: string): string;
declare function resolveConnectorConfig(input: any, endpoint: string, apiKey: string, readConfig: () => any): any;
declare function fetchAnalyticsWarehouse(args: any): Promise<any>;
declare function buildMetricInsight(rows: any[], analysisMode: string, metric: string, period: string, timeframe: string): any;

export const ANALYTICS_SCHEDULED_TREND_MONITOR = createDeclarativeCodeSkill({
  id: 'analytics-scheduled-trend-monitor',
  // Scheduled entry point in its own right: the spec gives this an Event/Schedule
  // trigger of its own, which is what a lower-order tool is not allowed to have.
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
      const metricsPath = input.metricsPath || '';
      const warehouseConfigPath = input.warehouseConfigPath || '';
      const endpoint = input.endpointUrl || String(ctx.config?.endpointUrl || '');
      const apiKey = (ctx.getCredential ? ctx.getCredential('apiKey') : undefined) || '';

      const output = function (modeValue, sourceValue, warehouseValue, connectorValue, dataValue, errorValue, noteValue) {
        return buildOutputEnvelope(ctx, modeValue, sourceValue, warehouseValue, connectorValue, dataValue, errorValue, noteValue);
      };
      const readLocalStore = function () { return readLocalMetricsStore(ctx); };
      const readWarehouseConfig = function () { return readWarehouseConfiguration(ctx); };
      const buildQuery = function () { return buildAnalyticsQuery(input, metric, period); };
      const connectorFromConfig = function () { return resolveConnectorConfig(input, endpoint, apiKey, readWarehouseConfig); };
      const fetchWarehouse = function () {
        return fetchAnalyticsWarehouse({ input, ctx, dryRun, metric, mode, endpoint, apiKey, buildQuery, connectorFromConfig });
      };
      const insightFor = function (rows, analysisMode) { return buildMetricInsight(rows, analysisMode, metric, period, timeframe); };

      try {
        if (!['report', 'trends', 'query'].includes(mode)) {
          const result = output('error', 'not-connected', false, 'not-configured', {}, 'Invalid analytics mode. Use report, trends, or query.', null);

          return result;
        }

        const localStore = readLocalStore();
        const availableMetrics = localStore.metrics.length ? localStore.metrics : Object.keys(localStore.data[0] || {}).filter((key) => key !== 'date');
        if ((mode === 'report' || mode === 'trends') && !metric) {
          const result = output('error', 'not-connected', false, 'not-configured', { availableMetrics }, 'A metric or dataset is required for report and trend analysis.', null);

          return result;
        }
        if (mode === 'query' && !input.query && !input.warehouseQuery && !metric) {
          const result = output('error', 'not-connected', false, 'not-configured', {}, 'A query or metric is required for query analysis.', null);

          return result;
        }
        if ((mode === 'report' || mode === 'trends') && sourceMode === 'local' && !availableMetrics.includes(metric)) {
          const result = output('error', 'not-connected', false, 'not-configured', { availableMetrics }, 'Unknown metric: ' + metric + '.', null);

          return result;
        }

        const warehouseRequested = sourceMode !== 'local';
        const warehouse = warehouseRequested ? await fetchWarehouse() : { connected: false, status: 'not-executed', rows: [], query: buildQuery(), connector: connectorFromConfig() };

        // Audit 1 Fix C: fetched warehouse rows are the monitor's history — the
        // previous handler returned them and dropped them, so a later warehouse
        // outage erased every trend it had observed. Durable under
        // metrics-history, appended per fetch (newest first, bounded); the
        // computed insight for this run is appended on the success path below.
        if (warehouse.connected && warehouse.rows.length) {
          const history = ctx.store.load('metrics-history', []);
          const historyList = Array.isArray(history) ? history : [];
          historyList.unshift({
            id: 'run_' + Date.now(),
            runAt: new Date().toISOString(),
            kind: 'fetch',
            metric: metric,
            mode: mode,
            rowCount: warehouse.rows.length,
            rows: warehouse.rows,
            query: warehouse.query,
            connector: { provider: warehouse.connector.provider, database: warehouse.connector.database, warehouse: warehouse.connector.warehouse },
          });
          ctx.store.save('metrics-history', historyList.slice(0, 90));
        }
        const warehouseRows = warehouse.rows || [];
        const localRows = localStore.data || [];
        const useWarehouse = warehouse.connected && warehouseRows.length > 0;
        const rows = useWarehouse ? warehouseRows : localRows;

        if (!rows.length) {
          const notConnected = output('not-connected', 'not-connected', warehouse.connected, warehouse.status, { query: warehouse.query || null, availableMetrics }, 'No grounded analytics data is available. Connect the warehouse or populate the local metrics store.', warehouse.status === 'not-configured' ? 'Warehouse is not connected; no live or local data was found.' : 'Warehouse data was unavailable or empty; no local fallback was available.');

          return notConnected;
        }

        if (dryRun) {
          const plan = output('dry-run', 'query-plan', false, 'not-executed', { query: warehouse.query || buildQuery(), parameters: input.parameters || {}, metric, mode, sourceMode }, null, 'Query plan prepared without executing a warehouse request.');

          return plan;
        }

        if (mode === 'query') {
          const sample = rows.slice(0, 20);
          const result = output(useWarehouse ? 'live' : 'local', useWarehouse ? 'warehouse' : 'local', useWarehouse, warehouse.status, { query: warehouse.query || buildQuery(), rowCount: rows.length, sample, explanation: 'Returned rows are grounded in the selected warehouse or local cache. Review the query and metric definitions before using them for a decision.' }, null, useWarehouse ? 'Warehouse query executed successfully.' : 'Query result uses the local metrics cache because the warehouse was not used.');

          return result;
        }

        const insight = insightFor(rows, mode);
        if (!insight) {
          const result = output('not-connected', 'not-connected', warehouse.connected, warehouse.status, { query: warehouse.query || null, availableMetrics }, 'No numeric values are available for metric ' + metric + '.', 'The selected source did not contain a usable metric series.');

          return result;
        }

        const source = useWarehouse ? 'warehouse' : (warehouseRequested && (warehouse.status === 'unavailable' || warehouse.status === 'not-configured') ? 'local-fallback' : 'local');

        // Audit 1 Fix C: the computed insight joins the run's history so later
        // runs can compare across dates (appended newest first, bounded).
        const insightHistory = ctx.store.load('metrics-history', []);
        const insightList = Array.isArray(insightHistory) ? insightHistory : [];
        insightList.unshift({
          id: 'run_' + Date.now(),
          runAt: new Date().toISOString(),
          kind: 'insight',
          metric: metric,
          mode: mode,
          source: source,
          insight: insight,
        });
        ctx.store.save('metrics-history', insightList.slice(0, 90));

        const result = output(useWarehouse ? 'live' : 'local', source, useWarehouse, warehouse.status, { insight }, null, useWarehouse ? 'Analysis includes live warehouse data.' : (source === 'local-fallback' ? 'Warehouse was unavailable; this analysis uses the local cache and may be stale.' : 'Analysis uses the local metrics cache; it is not live warehouse data.'));

        return result;
      } catch (error) {
        const result = output('error', 'not-connected', false, 'unavailable', {}, error instanceof Error ? error.message : String(error), 'Analytics execution failed before a grounded result could be produced.');

        return result;
      }
    }
  });
