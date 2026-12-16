export const SAFETY_BOUNDARY = "food safety / allergen protocol";
export const NL = "\n";

export function buildNotConnectedResponse(title: string, body: string) {
  return {
    success: false,
    status: "not-connected",
    connected: false,
    operation: "financial-forecast",
    data: { stepsAttempted: [], stepsSucceeded: [], stepsFailed: [], stepsUnavailable: [], stepStatus: {}, coverage: { attempted: 0, succeeded: 0, failed: 0, unavailable: 0 } },
    present: [{ id: "notice", title, kind: "text", body: body + NL + NL + SAFETY_BOUNDARY }],
    safetyBoundary: SAFETY_BOUNDARY,
  };
}

export function buildFailResponse(status: string, message: string, title: string, data: any = {}) {
  return {
    success: false,
    status,
    error: message,
    data,
    present: [{ id: "notice", title, kind: "text", body: message + NL + NL + SAFETY_BOUNDARY }],
    safetyBoundary: SAFETY_BOUNDARY,
  };
}

export function buildDoneResponse(
  success: boolean,
  status: string,
  bodyLines: string[],
  steps: { stepsAttempted: string[]; stepsSucceeded: string[]; stepsFailed: string[]; stepsUnavailable: string[]; stepStatus: Record<string, string> },
  dataExtra: any = {}
) {
  const body = bodyLines.join(NL);
  const data = Object.assign(
    {
      ...steps,
      coverage: {
        attempted: steps.stepsAttempted.length,
        succeeded: steps.stepsSucceeded.length,
        failed: steps.stepsFailed.length,
        unavailable: steps.stepsUnavailable.length,
      },
    },
    dataExtra
  );
  return {
    success,
    status,
    data,
    present: [{ id: "forecast", title: "Financial forecast", kind: "text", body }],
    safetyBoundary: SAFETY_BOUNDARY,
  };
}

export function buildNoDataSourceReport() {
  const lines = [];
  lines.push("No restaurant data source is configured.");
  lines.push("");
  lines.push("Set dataSource in this Skill\u2019s settings to the POS or accounting system the figures come from.");
  return lines;
}

export function buildNoDelegateReport() {
  const lines = [];
  lines.push("No lower-order tooling is available in this environment.");
  lines.push("");
  lines.push("Supply financial inputs directly (revenue, cogs, laborCost) to compute a forecast from local data.");
  return lines;
}

export function buildAllFailedReport(stepStatus: Record<string, string>) {
  const lines = [];
  lines.push("Forecast aborted: all lower-order tools failed or were unavailable.");
  lines.push("");
  lines.push("Step results:");
  lines.push("  - menu_engineering: " + stepStatus.menu_engineering);
  lines.push("  - supply_chain: " + stepStatus.supply_chain);
  lines.push("  - shift_prep: " + stepStatus.shift_prep);
  lines.push("");
  lines.push("No forecast was produced.");
  return lines;
}

export function buildForecastReport(
  revenue: number,
  cogs: number,
  laborCost: number,
  netProfit: number,
  stepsSucceeded: string[],
  stepsFailed: string[],
  stepsAttempted: string[],
  stepErrors: Record<string, string>,
  menuSummary: { stars: number; puzzles: number; plowhorses: number; dogs: number },
  totalReorderCost: number,
  itemsFlagged: number,
  prepShortage: number,
  forecast: Array<{ period: number; revenue: number; cogs: number; labor: number; profit: number; variance: number; flag: string }>,
  forecastHorizon: number,
  varianceThreshold: number,
  varianceAlerts: number,
  cfg: any
) {
  const lines = [];
  lines.push("Financial performance forecast (derived locally; variance is a deterministic trend, not a random forecast).");
  lines.push("");
  lines.push("Current P&L: revenue=" + revenue + ", COGS=" + cogs + ", labor=" + laborCost + ", netProfit=" + netProfit + ", primeCost=" + (cogs + laborCost));
  lines.push("");
  if (stepsSucceeded.length > 0) {
    lines.push("Delegated analysis coverage (" + stepsSucceeded.length + " of " + stepsAttempted.length + " tools succeeded):");
    stepsSucceeded.forEach(function (s) { lines.push("  - " + s + ": succeeded"); });
  }
  if (stepsFailed.length > 0) {
    lines.push("Delegated analysis failed (" + stepsFailed.length + " tools):");
    stepsFailed.forEach(function (s) { lines.push("  - " + s + ": failed (" + (stepErrors[s] || "lower-order tool not configured") + ")"); });
    lines.push("");
    lines.push("Values from " + stepsFailed.join(", ") + " were not available and are reported as zero in the forecast.");
  }
  lines.push("");
  lines.push("Menu engineering: stars=" + menuSummary.stars + ", puzzles=" + menuSummary.puzzles + ", plowhorses=" + menuSummary.plowhorses + ", dogs=" + menuSummary.dogs);
  lines.push("Supply chain: reorder cost=" + Math.round(totalReorderCost * 100) / 100 + ", items flagged=" + itemsFlagged);
  lines.push("Shift prep: shortage=" + prepShortage);
  lines.push("");
  lines.push("Forecast (" + forecastHorizon + " periods, threshold=" + (varianceThreshold * 100) + "%):");
  forecast.forEach(function (f) {
    lines.push("  Period " + f.period + ": revenue=" + f.revenue + ", COGS=" + f.cogs + ", labor=" + f.labor + ", profit=" + f.profit + ", variance=" + f.variance + "%, flag=" + f.flag);
  });
  lines.push("");
  lines.push("Variance alerts: " + varianceAlerts);
  lines.push("");
  lines.push(SAFETY_BOUNDARY);
  return lines;
}

export function computeForecast(
  revenue: number,
  cogs: number,
  laborCost: number,
  forecastHorizon: number,
  varianceThreshold: number
) {
  const forecast = [];
  for (let i = 1; i <= forecastHorizon; i++) {
    const trendFactor = 1 + (i - 1) * 0.01;
    const periodRevenue = Math.round(revenue * trendFactor * 100) / 100;
    const periodCogs = Math.round(cogs * trendFactor * 100) / 100;
    const periodLabor = Math.round(laborCost * trendFactor * 100) / 100;
    const periodProfit = Math.round((periodRevenue - periodCogs - periodLabor) * 100) / 100;
    const baseVariance = revenue > 0 ? ((periodRevenue - revenue) / revenue) : 0;
    const variance = Math.round(baseVariance * 10000) / 100;
    const flag = Math.abs(baseVariance) > varianceThreshold ? "high-variance" : "normal";
    forecast.push({ period: i, revenue: periodRevenue, cogs: periodCogs, labor: periodLabor, profit: periodProfit, variance, flag });
  }
  return forecast;
}

export function parseInput(input: any) {
  const varianceThreshold = Number(input.varianceThreshold || 0.1);
  const forecastHorizon = Math.max(1, Math.min(50, Number(input.forecastHorizon || 12)));
  const dateRange = input.dateRange || { start: "", end: "" };
  const revenue = Number(input.revenue || 0);
  const cogs = Number(input.cogs || 0);
  const laborCost = Number(input.laborCost || 0);
  const netProfit = Number(input.netProfit || 0);
  return { varianceThreshold, forecastHorizon, dateRange, revenue, cogs, laborCost, netProfit };
}

export function delegateToMenuEngineering(ctx: any, cfg: any) {
  return ctx.delegate("restaurant-menu-engineering-cost-strategist", {
    operation: "menu-engineering",
    itemIds: cfg.itemIds || [],
    popularity: cfg.popularity || {},
    profitability: cfg.profitability || {},
  });
}

export function delegateToSupplyChain(ctx: any, cfg: any) {
  return ctx.delegate("restaurant-supply-chain-inventory-reorder-manager", {
    operation: "inventory-reorder",
    items: cfg.inventoryItems || [],
    reorderPoints: cfg.reorderPoints || {},
    safetyStock: cfg.safetyStock || {},
    leadTimes: cfg.leadTimes || {},
    unitCosts: cfg.unitCosts || {},
    dryRun: true,
  });
}

export function delegateToShiftPrep(ctx: any, input: any, cfg: any) {
  return ctx.delegate("restaurant-shift-prep-list-copilot", {
    operation: "shift-prep",
    date: input.date || new Date().toISOString().split("T")[0],
    forecastCovers: Number(cfg.forecastCovers || 0),
    prepRatios: cfg.prepRatios || {},
    currentStock: cfg.currentStock || {},
    shift: cfg.shift || "all",
  });
}