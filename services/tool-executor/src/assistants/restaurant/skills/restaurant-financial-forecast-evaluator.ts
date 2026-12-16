// @ts-nocheck

import { Tool } from '../../../types';
import { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } from '../../../adk/code-skill-factory';
import { serPreambleData, serializePreamble } from '../../../adk/code-skill-factory/preamble-serializer';
import { restaurantResultSchema, RESTAURANT_SAFETY_BOUNDARY, RESTAURANT_PRESENT_SCHEMA } from '../restaurant-contract';
import {
  SAFETY_BOUNDARY,
  NL,
  buildDoneResponse,
  buildNoDataSourceReport,
  buildNoDelegateReport,
  buildAllFailedReport,
  buildForecastReport,
  computeForecast,
  parseInput,
  delegateToMenuEngineering,
  delegateToSupplyChain,
  delegateToShiftPrep,
} from './helpers';

const FINANCIAL_FORECAST_CONFIG = createSchemaRecord({
  forecastHorizonDays: SchemaProps.number({ description: 'Default forecast horizon in days', default: 12 }),
  varianceThresholdPercent: SchemaProps.number({ description: 'Default variance threshold as a percentage (e.g., 10 = 10%)', default: 10 }),
  highVarianceAlertThreshold: SchemaProps.number({ description: 'Number of high-variance periods before alert', default: 3 }),
  dataSource: SchemaProps.text({
    description: 'Restaurant data source the figures come from, such as a POS or accounting system',
    required: true,
  }),
});

const FINANCIAL_FORECAST_INPUT_SCHEMA = createSchemaRecord({
  dateRange: SchemaProps.object({ start: SchemaProps.text({ description: 'Start date (YYYY-MM-DD)' }), end: SchemaProps.text({ description: 'End date (YYYY-MM-DD)' }) }, { description: 'Date range for financial analysis' }),
  forecastHorizon: SchemaProps.number({ description: 'Number of periods to forecast (weeks/months)', default: 12 }),
  varianceThreshold: SchemaProps.number({ description: 'Variance threshold as decimal (e.g., 0.1 = 10%)', default: 0.1 }),
  revenue: SchemaProps.number({ description: 'Current revenue (optional, can be sourced from financial analytics)' }),
  cogs: SchemaProps.number({ description: 'Current cost of goods sold (optional)' }),
  laborCost: SchemaProps.number({ description: 'Current labor cost (optional)' }),
  netProfit: SchemaProps.number({ description: 'Current net profit (optional)' }),
  date: SchemaProps.text({ description: 'Forecast date (YYYY-MM-DD)' }),
  timeRange: SchemaProps.text({ description: 'Time range for demand forecast (e.g., 7d, 30d)' }),
  metric: SchemaProps.text({ description: 'Demand metric (covers, revenue, etc.)' }),
  accountIds: SchemaProps.stringArray({ description: 'Account identifiers for variance analysis' }),
  comparisonPeriod: SchemaProps.text({ description: 'Comparison period identifier' }),
});

export const RESTAURANT_FINANCIAL_FORECAST_EVALUATOR = createDeclarativeCodeSkill({
  id: 'restaurant-financial-forecast-evaluator',
  name: 'Restaurant Financial Performance & Demand Forecast Evaluator',
  description: 'Evaluate financial performance (P&L, variance, trends) and forecast demand by delegating to menu engineering, supply chain reorder, and shift prep copilot skills. Forecasts are deterministic (derived from supplied P&L with a trend factor), not random. Reports not-connected when ASSISTANT_HOME is absent.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: FINANCIAL_FORECAST_INPUT_SCHEMA,
  outputSchema: restaurantResultSchema('Forecast result data including P&L, variance, demand projections, delegation coverage, and step results'),
  triggers: [
    { kind: 'schedule', cron: '0 8 * * 1' },
  ],
  isSkill: true,
  domainKnowledge: 'Restaurant P&L accounting, variance analysis, demand forecasting, menu engineering economics, and inventory reorder logic',
  manifest: {
    configSchema: FINANCIAL_FORECAST_CONFIG
  },
  preamble: [
    serPreambleData('SAFETY_BOUNDARY', SAFETY_BOUNDARY),
    serPreambleData('NL', NL),
    serializePreamble([
      buildDoneResponse, buildNoDataSourceReport, buildNoDelegateReport, buildAllFailedReport,
      buildForecastReport, computeForecast, parseInput, delegateToMenuEngineering,
      delegateToSupplyChain, delegateToShiftPrep,
    ]),
  ].join('\n'),
  handler: async function handler(input, ctx) {
    const cfg = ctx.config || {};
    const dataSource = String(cfg.dataSource || '');

    const { varianceThreshold, forecastHorizon, dateRange, revenue, cogs, laborCost, netProfit } = parseInput(input);

    const delegatedTo = ['restaurant-menu-engineering-cost-strategist', 'restaurant-supply-chain-inventory-reorder-manager', 'restaurant-shift-prep-list-copilot'];
    const stepStatus = { menu_engineering: 'not-attempted', supply_chain: 'not-attempted', shift_prep: 'not-attempted' };
    const stepErrors: Record<string, string> = {};
    const stepsAttempted: string[] = [];
    const stepsSucceeded: string[] = [];
    const stepsFailed: string[] = [];
    const stepsUnavailable: string[] = [];
    const steps = { stepsAttempted, stepsSucceeded, stepsFailed, stepsUnavailable, stepStatus };

    if (!dataSource) {
      const lines = buildNoDataSourceReport();
      return buildDoneResponse(false, 'not-connected', lines, steps, null);
    }

    if (!ctx.delegate) {
      const lines = buildNoDelegateReport();
      return buildDoneResponse(false, 'not-connected', lines, steps, null);
    }

    stepsAttempted.push('menu_engineering');
    let menuSummary = { stars: 0, puzzles: 0, plowhorses: 0, dogs: 0 };
    try {
      const menuResult = await delegateToMenuEngineering(ctx, cfg);
      if (menuResult && menuResult.success === false) {
        stepErrors.menu_engineering = menuResult.error || 'Lower-order tool not configured';
        stepsFailed.push('menu_engineering');
        stepStatus.menu_engineering = 'failed';
      } else {
        const menuData = (menuResult && menuResult.data) || {};
        menuSummary = menuData.summary || { stars: 0, puzzles: 0, plowhorses: 0, dogs: 0 };
        stepsSucceeded.push('menu_engineering');
        stepStatus.menu_engineering = 'succeeded';
      }
    } catch (error) {
      const err = error instanceof Error ? error.message : String(error);
      stepErrors.menu_engineering = err;
      stepsFailed.push('menu_engineering');
      stepStatus.menu_engineering = 'failed';
    }

    stepsAttempted.push('supply_chain');
    let totalReorderCost = 0;
    let itemsFlagged = 0;
    try {
      const supplyResult = await delegateToSupplyChain(ctx, cfg);
      if (supplyResult && supplyResult.success === false) {
        stepErrors.supply_chain = supplyResult.error || 'Lower-order tool not configured';
        stepsFailed.push('supply_chain');
        stepStatus.supply_chain = 'failed';
      } else {
        const supplyData = (supplyResult && supplyResult.data) || {};
        totalReorderCost = Number(supplyData.totalCost || 0);
        itemsFlagged = Number(supplyData.itemsFlagged || supplyData.summary?.items || 0);
        stepsSucceeded.push('supply_chain');
        stepStatus.supply_chain = 'succeeded';
      }
    } catch (error) {
      const err = error instanceof Error ? error.message : String(error);
      stepErrors.supply_chain = err;
      stepsFailed.push('supply_chain');
      stepStatus.supply_chain = 'failed';
    }

    stepsAttempted.push('shift_prep');
    let prepShortage = 0;
    try {
      const prepResult = await delegateToShiftPrep(ctx, input, cfg);
      if (prepResult && prepResult.success === false) {
        stepErrors.shift_prep = prepResult.error || 'Lower-order tool not configured';
        stepsFailed.push('shift_prep');
        stepStatus.shift_prep = 'failed';
      } else {
        const prepData = (prepResult && prepResult.data && typeof prepResult.data === 'object') ? prepResult.data : {};
        prepShortage = Number(prepData.totals?.shortage || prepData.totals?.shortage || 0);
        stepsSucceeded.push('shift_prep');
        stepStatus.shift_prep = 'succeeded';
      }
    } catch (error) {
      const err = error instanceof Error ? error.message : String(error);
      stepErrors.shift_prep = err;
      stepsFailed.push('shift_prep');
      stepStatus.shift_prep = 'failed';
    }

    const allConnected = stepsFailed.length === 0;
    const partial = stepsFailed.length > 0 && stepsSucceeded.length > 0;
    if (!allConnected && !partial) {
      const lines = buildAllFailedReport(stepStatus);
      return buildDoneResponse(false, 'failed', lines, steps, { error: 'All delegated tools failed or were unavailable', delegatedTo, stepErrors, stepResults: {} });
    }

    const forecast = computeForecast(revenue, cogs, laborCost, forecastHorizon, varianceThreshold);
    const varianceAlerts = forecast.filter(f => f.flag === 'high-variance').length;

    const resultData = {
      dateRange,
      forecastHorizon,
      varianceThreshold,
      currentPnL: { revenue, cogs, laborCost, netProfit, primeCost: cogs + laborCost, grossMargin: revenue > 0 ? Math.round((revenue - cogs) / revenue * 10000) / 100 : 0 },
      menuEngineering: { summary: menuSummary, topQuadrant: 'star' },
      supplyChain: { reorderCost: totalReorderCost, itemsFlagged },
      shiftPrep: { forecastCovers: cfg.forecastCovers || 0, prepShortage },
      forecast,
      varianceAlerts,
      delegatedTo,
      stepStatus,
      stepErrors: stepsFailed.length > 0 ? stepErrors : undefined,
    };

    const lines = buildForecastReport(
      revenue,
      cogs,
      laborCost,
      netProfit,
      stepsSucceeded,
      stepsFailed,
      stepsAttempted,
      stepErrors,
      menuSummary,
      totalReorderCost,
      itemsFlagged,
      prepShortage,
      forecast,
      forecastHorizon,
      varianceThreshold,
      varianceAlerts,
      cfg
    );

    return buildDoneResponse(allConnected, allConnected ? 'ok' : (partial ? 'partial' : 'failed'), lines, steps, resultData);
  }
});
RESTAURANT_FINANCIAL_FORECAST_EVALUATOR.configSchema = FINANCIAL_FORECAST_CONFIG;