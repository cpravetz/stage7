/**
 * Pure analytics helpers shared by the analytics skills and serialized into
 * their sandbox preambles (see analytics-preamble.ts). They reference only
 * their arguments — no module scope, no ctx.
 */

export function normalizeRows(value: any): any[] {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value.rows)) return value.rows;
  if (Array.isArray(value.data)) return value.data;
  if (Array.isArray(value.result)) return value.result;
  if (Array.isArray(value.metrics)) return value.metrics;
  if (Array.isArray(value.record)) return value.record;
  return [];
}

export function safeIdentifier(value: any): string {
  return String(value || 'value').replace(/[^A-Za-z0-9_]/g, '_');
}

export function sliceData(periodValue: string, dataArray: any): any[] {
  const data = Array.isArray(dataArray) ? dataArray : [];
  if (periodValue === '7d') return data.slice(-7);
  if (periodValue === '30d') return data.slice(-30);
  if (periodValue === '90d') return data.slice(-90);
  if (periodValue === '1y') {
    const start = new Date();
    start.setFullYear(start.getFullYear() - 1);
    return data.filter((row: any) => new Date(row.date) >= start);
  }
  if (periodValue === 'YTD') {
    const start = new Date(new Date().getFullYear(), 0, 1);
    return data.filter((row: any) => new Date(row.date) >= start);
  }
  return data.slice(-30);
}

export function computeStats(values: any[]): {
  sum: number;
  avg: number;
  min: number;
  max: number;
  growthRate: number;
  pctChange: number;
} {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!nums.length) return { sum: 0, avg: 0, min: 0, max: 0, growthRate: 0, pctChange: 0 };
  const sum = nums.reduce((total, value) => total + value, 0);
  const avg = sum / nums.length;
  const min = Math.min.apply(null, nums);
  const max = Math.max.apply(null, nums);
  const first = nums[0];
  const last = nums[nums.length - 1];
  const pctChange = first !== 0 ? ((last - first) / Math.abs(first)) * 100 : 0;
  const growthRate = nums.length > 1 ? (last - first) / (nums.length - 1) : 0;
  return {
    sum: Math.round(sum * 100) / 100,
    avg: Math.round(avg * 100) / 100,
    min,
    max,
    growthRate: Math.round(growthRate * 100) / 100,
    pctChange: Math.round(pctChange * 100) / 100,
  };
}

export function linearRegression(values: any[]): { slope: number; intercept: number; rSquared: number } {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  const n = nums.length;
  if (n < 2) return { slope: 0, intercept: nums[0] || 0, rSquared: 0 };
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumX2 = 0;
  for (let index = 0; index < n; index += 1) {
    sumX += index;
    sumY += nums[index];
    sumXY += index * nums[index];
    sumX2 += index * index;
  }
  const denom = n * sumX2 - sumX * sumX;
  const slope = denom !== 0 ? (n * sumXY - sumX * sumY) / denom : 0;
  const intercept = (sumY - slope * sumX) / n;
  const meanY = sumY / n;
  const ssRes = nums.reduce((total, value, index) => total + Math.pow(value - (slope * index + intercept), 2), 0);
  const ssTot = nums.reduce((total, value) => total + Math.pow(value - meanY, 2), 0);
  return {
    slope: Math.round(slope * 10000) / 10000,
    intercept: Math.round(intercept * 10000) / 10000,
    rSquared: ssTot === 0 ? 0 : Math.round((1 - ssRes / ssTot) * 10000) / 10000,
  };
}

export function movingAverage(values: number[], windowSize: number): Array<number | null> {
  const result: Array<number | null> = [];
  for (let index = 0; index < values.length; index += 1) {
    if (index < windowSize - 1) {
      result.push(null);
    } else {
      const windowValues = values.slice(index - windowSize + 1, index + 1);
      result.push(windowValues.reduce((total, value) => total + value, 0) / windowSize);
    }
  }
  return result;
}

export function detectAnomalies(values: any[], threshold: number): Array<{ index: number; value: number; zScore: number }> {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (nums.length < 3) return [];
  const mean = nums.reduce((total, value) => total + value, 0) / nums.length;
  const std = Math.sqrt(nums.reduce((total, value) => total + Math.pow(value - mean, 2), 0) / nums.length);
  return nums
    .map((value, index) => ({
      index,
      value,
      zScore: std > 0 ? Math.round(((value - mean) / std) * 100) / 100 : 0,
    }))
    .filter((item) => Math.abs(item.zScore) > threshold);
}

export function metricValues(rows: any[], metricName: string): number[] {
  return rows
    .map((row) => row && (row[metricName] ?? row.value ?? row.metric_value))
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
}

// ---------------------------------------------------------------------------
// ctx/input-parameterized helpers (serialized into the sandbox preamble too;
// they reference only their arguments plus the pure helpers above).
// ---------------------------------------------------------------------------

export function buildOutputEnvelope(
  ctx: any,
  modeValue: string,
  sourceValue: string,
  warehouseValue: any,
  connectorValue: any,
  dataValue: any,
  errorValue: any,
  noteValue: any,
): Record<string, any> {
  const failed = modeValue === 'not-connected' || modeValue === 'error';
  const envelope: Record<string, any> = {
    success: !failed,
    source: sourceValue,
    warehouseConnected: warehouseValue,
    connectorStatus: connectorValue,
    data: dataValue || {},
    error: errorValue || null,
    note: noteValue || null,
  };
  // A failure envelope with nothing to render leaves the operator staring
  // at a blank panel, so the reason is surfaced as a block too.
  if (failed && errorValue) {
    envelope.present = [ctx.render.text(
      'analytics-error',
      modeValue === 'not-connected' ? 'Connection required' : 'Analytics error',
      String(errorValue) + (noteValue ? '\n\n' + String(noteValue) : ''),
    )];
  }
  return envelope;
}

export function readLocalMetricsStore(ctx: any): { metrics: string[]; data: any[] } {
  try {
    const parsed = ctx.store.load('metricsPath', null);
    if (!parsed) return { metrics: [], data: [] };
    if (Array.isArray(parsed)) return { metrics: [], data: parsed };
    return {
      metrics: Array.isArray(parsed.metrics) ? parsed.metrics : [],
      data: Array.isArray(parsed.data) ? parsed.data : [],
    };
  } catch (error) {
    return { metrics: [], data: [] };
  }
}

export function readWarehouseConfiguration(ctx: any): {
  endpoint: string;
  apiKey: string;
  provider: string;
  database: string;
  warehouse: string;
  queryTimeoutMs: number;
} {
  try {
    const parsed = ctx.store.load('warehouseConfigPath', null);
    if (!parsed) throw new Error('Warehouse configuration is not available');
    return {
      endpoint: parsed.endpointUrl || parsed.endpoint || parsed.baseUrl || parsed.url || '',
      apiKey: parsed.apiKey || parsed.token || parsed.accessToken || '',
      provider: parsed.provider || 'custom',
      database: parsed.defaultDatabase || parsed.database || '',
      warehouse: parsed.defaultWarehouse || parsed.warehouse || '',
      queryTimeoutMs: Number(parsed.queryTimeoutMs) || 120000,
    };
  } catch (error) {
    return { endpoint: '', apiKey: '', provider: 'custom', database: '', warehouse: '', queryTimeoutMs: 120000 };
  }
}

export function buildAnalyticsQuery(input: any, metric: string, period: string): string {
  const requested = input.query || input.warehouseQuery;
  if (requested) return String(requested);
  const field = safeIdentifier(metric || 'value');
  const filters = input.filters && typeof input.filters === 'object' ? input.filters : {};
  const filterText = Object.keys(filters).length
    ? ' AND ' + Object.keys(filters).map((key) => key + ' = ' + JSON.stringify(filters[key])).join(' AND ')
    : '';
  return 'SELECT date, ' + field + ' AS value FROM metrics WHERE date >= CURRENT_DATE - INTERVAL '
    + JSON.stringify(period) + filterText + ' ORDER BY date';
}

export function resolveConnectorConfig(input: any, endpoint: string, apiKey: string, readConfig: () => any): any {
  const config = readConfig();
  return {
    endpoint: endpoint || config.endpoint,
    apiKey: apiKey || config.apiKey,
    provider: input.provider || config.provider || 'custom',
    database: input.database || config.database || '',
    warehouse: input.warehouse || config.warehouse || '',
    queryTimeoutMs: Math.max(1000, Number(input.queryTimeoutMs) || Number(config.queryTimeoutMs) || 120000),
  };
}

export async function fetchAnalyticsWarehouse(args: {
  input: any;
  ctx: any;
  dryRun: boolean;
  metric: string;
  mode: string;
  endpoint: string;
  apiKey: string;
  buildQuery: () => string;
  connectorFromConfig: () => any;
}): Promise<any> {
  const { input, dryRun, metric, mode, buildQuery, connectorFromConfig } = args;
  const connector = connectorFromConfig();
  const query = buildQuery();
  if (dryRun) {
    return { connected: false, status: 'not-executed', rows: [], query, connector };
  }
  if (!connector.endpoint || !connector.apiKey) {
    return { connected: false, status: 'not-configured', rows: [], query, connector };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), connector.queryTimeoutMs);
  try {
    const response = await fetch(connector.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': connector.apiKey },
      body: JSON.stringify({
        query,
        parameters: input.parameters || {},
        metric,
        mode,
        provider: connector.provider,
        database: connector.database,
        warehouse: connector.warehouse,
        dimensions: input.dimensions || [],
        filters: input.filters || {},
      }),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!response.ok) {
      return { connected: false, status: 'unavailable', rows: [], query, connector, error: 'Warehouse returned HTTP ' + response.status };
    }
    const payload = await response.json().catch(() => null);
    return { connected: true, status: 'connected', rows: normalizeRows(payload), query, connector, payload };
  } catch (error) {
    clearTimeout(timeout);
    return { connected: false, status: 'unavailable', rows: [], query, connector, error: error instanceof Error ? error.message : String(error) };
  }
}

export function buildMetricInsight(rows: any[], analysisMode: string, metric: string, period: string, timeframe: string): any {
  const selectedPeriod = analysisMode === 'trends' ? timeframe : period;
  const slice = sliceData(selectedPeriod, rows);
  const values = metricValues(slice, metric);
  if (!values.length) return null;
  const stats = computeStats(values);
  const regression = linearRegression(values);
  const anomalies = detectAnomalies(values, 2);
  const trendDirection = regression.slope > 0.01 ? 'increasing' : regression.slope < -0.01 ? 'decreasing' : 'flat';
  const confidence = regression.rSquared > 0.7 ? 'high' : regression.rSquared > 0.4 ? 'medium' : 'low';
  const interpretation = analysisMode === 'trends'
    ? (trendDirection === 'increasing' ? 'Upward trend detected' : trendDirection === 'decreasing' ? 'Downward trend detected' : 'No clear trend')
    : (stats.pctChange > 10 ? 'Strong positive movement' : stats.pctChange < -10 ? 'Significant decline' : 'Relatively stable');
  const recommendation = stats.pctChange < -10
    ? 'Investigate root causes and validate the affected metric definition.'
    : anomalies.length
      ? 'Review anomalous periods before acting on the metric.'
      : 'Continue monitoring and compare against the agreed business baseline.';
  return {
    metric,
    period: selectedPeriod,
    dataPoints: values.length,
    stats,
    trend: analysisMode === 'trends'
      ? { direction: trendDirection, slope: regression.slope, rSquared: regression.rSquared, confidence }
      : undefined,
    movingAverages: analysisMode === 'trends'
      ? { ma7: movingAverage(values, 7).slice(-7), ma30: movingAverage(values, 30).slice(-7) }
      : undefined,
    anomalies: anomalies.map((item) => ({ index: item.index, value: item.value, severity: Math.abs(item.zScore) > 3 ? 'critical' : 'warning' })),
    breakdown: slice.map((row: any, index: number) => ({ date: row.date || null, value: values[index] })),
    interpretation,
    recommendation,
    explanation: interpretation + '. ' + recommendation,
  };
}
