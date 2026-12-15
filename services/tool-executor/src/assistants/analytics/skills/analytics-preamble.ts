import { serializePreamble } from "../../../adk/code-skill-factory/preamble-serializer";
import {
  normalizeRows,
  safeIdentifier,
  sliceData,
  computeStats,
  linearRegression,
  movingAverage,
  detectAnomalies,
  metricValues,
  buildOutputEnvelope,
  readLocalMetricsStore,
  readWarehouseConfiguration,
  buildAnalyticsQuery,
  resolveConnectorConfig,
  fetchAnalyticsWarehouse,
  buildMetricInsight,
} from "./analytics-helpers";

/**
 * Preamble serialized into the analytics skills' sandbox so their handlers
 * call the shared helpers instead of re-declaring them per skill.
 */
export const ANALYTICS_PREAMBLE = serializePreamble([
  normalizeRows,
  safeIdentifier,
  sliceData,
  computeStats,
  linearRegression,
  movingAverage,
  detectAnomalies,
  metricValues,
  buildOutputEnvelope,
  readLocalMetricsStore,
  readWarehouseConfiguration,
  buildAnalyticsQuery,
  resolveConnectorConfig,
  fetchAnalyticsWarehouse,
  buildMetricInsight,
]);
