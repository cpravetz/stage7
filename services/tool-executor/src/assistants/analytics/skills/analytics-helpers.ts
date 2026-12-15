import { ANALYTICS_PREAMBLE } from './analytics-preamble';

declare function buildOutputEnvelope(ctx: any, modeValue: string, sourceValue: string, warehouseValue: any, connectorValue: any, dataValue: any, errorValue: any, noteValue: any): Record<string, any>;
declare function readLocalMetricsStore(ctx: any): { metrics: string[]; data: any[] };
declare function readWarehouseConfiguration(ctx: any): { endpoint: string; apiKey: string; provider: string; database: string; warehouse: string; queryTimeoutMs: number };
declare function buildAnalyticsQuery(input: any, metric: string, period: string): string;
declare function resolveConnectorConfig(input: any, endpoint: string, apiKey: string, readConfig: () => any): any;
declare function fetchAnalyticsWarehouse(args: any): Promise<any>;
declare function buildMetricInsight(rows: any[], analysisMode: string, metric: string, period: string, timeframe: string): any;

export const VALID_MODES = ['report', 'trends', 'query'] as const;

export function validateMode(mode: string): string | null {
  if (!VALID_MODES.includes(mode as any)) {
    return 'Invalid analytics mode. Use report, trends, or query.';
  }
  return null;
}

export function buildOutput(ctx: any) {
  return function (modeValue: string, sourceValue: string, warehouseValue: any, connectorValue: any, dataValue: any, errorValue: any, noteValue: any) {
    return buildOutputEnvelope(ctx, modeValue, sourceValue, warehouseValue, connectorValue, dataValue, errorValue, noteValue);
  };
}

export function buildReadLocalStore(ctx: any) {
  return function () { return readLocalMetricsStore(ctx); };
}

export function buildReadWarehouseConfig(ctx: any) {
  return function () { return readWarehouseConfiguration(ctx); };
}

export function buildBuildQuery(input: any, metric: string, period: string) {
  return function () { return buildAnalyticsQuery(input, metric, period); };
}

export function buildConnectorFromConfig(input: any, endpoint: string, apiKey: string, readWarehouseConfig: () => any) {
  return function () { return resolveConnectorConfig(input, endpoint, apiKey, readWarehouseConfig); };
}

export function buildFetchWarehouse(input: any, ctx: any, dryRun: boolean, metric: string, mode: string, endpoint: string, apiKey: string, buildQuery: () => string, connectorFromConfig: () => any) {
  return function () {
    return fetchAnalyticsWarehouse({ input, ctx, dryRun, metric, mode, endpoint, apiKey, buildQuery, connectorFromConfig });
  };
}

export function buildInsightFor(metric: string, period: string, timeframe: string) {
  return function (rows: any[], analysisMode: string) { return buildMetricInsight(rows, analysisMode, metric, period, timeframe); };
}

export function getAvailableMetrics(localStore: { metrics: string[]; data: any[] }): string[] {
  return localStore.metrics.length ? localStore.metrics : Object.keys(localStore.data[0] || {}).filter((key) => key !== 'date');
}

export function validateMetricRequired(mode: string, metric: string, output: any) {
  if ((mode === 'report' || mode === 'trends') && !metric) {
    return output('error', 'not-connected', false, 'not-configured', { availableMetrics: [] }, 'A metric or dataset is required for report and trend analysis.', null);
  }
  return null;
}

export function validateQueryRequired(mode: string, input: any, metric: string, output: any) {
  if (mode === 'query' && !input.query && !input.warehouseQuery && !metric) {
    return output('error', 'not-connected', false, 'not-configured', {}, 'A query or metric is required for query analysis.', null);
  }
  return null;
}

export function validateMetricExists(mode: string, sourceMode: string, metric: string, availableMetrics: string[], output: any) {
  if ((mode === 'report' || mode === 'trends') && sourceMode === 'local' && !availableMetrics.includes(metric)) {
    return output('error', 'not-connected', false, 'not-configured', { availableMetrics }, 'Unknown metric: ' + metric + '.', null);
  }
  return null;
}

export function buildNotConnectedOutput(output: any, warehouse: any, availableMetrics: string[]) {
  return output('not-connected', 'not-connected', warehouse.connected, warehouse.status, { query: warehouse.query || null, availableMetrics }, 'No grounded analytics data is available. Connect the warehouse or populate the local metrics store.', warehouse.status === 'not-configured' ? 'Warehouse is not connected; no live or local data was found.' : 'Warehouse data was unavailable or empty; no local fallback was available.');
}

export function buildDryRunOutput(output: any, warehouse: any, input: any, metric: string, mode: string, sourceMode: string) {
  return output('dry-run', 'query-plan', false, 'not-executed', { query: warehouse.query || buildAnalyticsQuery(input, metric, input.period || '30d'), parameters: input.parameters || {}, metric, mode, sourceMode }, null, 'Query plan prepared without executing a warehouse request.');
}

export function buildQueryOutput(output: any, useWarehouse: boolean, warehouse: any, rows: any[], buildQuery: () => string) {
  const sample = rows.slice(0, 20);
  return output(useWarehouse ? 'live' : 'local', useWarehouse ? 'warehouse' : 'local', useWarehouse, warehouse.status, { query: warehouse.query || buildQuery(), rowCount: rows.length, sample, explanation: 'Returned rows are grounded in the selected warehouse or local cache. Review the query and metric definitions before using them for a decision.' }, null, useWarehouse ? 'Warehouse query executed successfully.' : 'Query result uses the local metrics cache because the warehouse was not used.');
}

export function buildInsightErrorOutput(output: any, warehouse: any, metric: string, availableMetrics: string[]) {
  return output('not-connected', 'not-connected', warehouse.connected, warehouse.status, { query: warehouse.query || null, availableMetrics }, 'No numeric values are available for metric ' + metric + '.', 'The selected source did not contain a usable metric series.');
}

export function determineSource(useWarehouse: boolean, warehouseRequested: boolean, warehouse: any): string {
  return useWarehouse ? 'warehouse' : (warehouseRequested && (warehouse.status === 'unavailable' || warehouse.status === 'not-configured') ? 'local-fallback' : 'local');
}

export function buildFinalOutput(output: any, useWarehouse: boolean, source: string, warehouse: any, insight: any) {
  return output(useWarehouse ? 'live' : 'local', source, useWarehouse, warehouse.status, { insight }, null, useWarehouse ? 'Analysis includes live warehouse data.' : (source === 'local-fallback' ? 'Warehouse was unavailable; this analysis uses the local cache and may be stale.' : 'Analysis uses the local metrics cache; it is not live warehouse data.'));
}

export function buildErrorOutput(output: any, error: any) {
  return output('error', 'not-connected', false, 'unavailable', {}, error instanceof Error ? error.message : String(error), 'Analytics execution failed before a grounded result could be produced.');
}

export function saveMetricsHistory(ctx: any, warehouse: any, metric: string, mode: string) {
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
}

export function saveInsightHistory(ctx: any, insight: any, metric: string, mode: string, source: string) {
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
}