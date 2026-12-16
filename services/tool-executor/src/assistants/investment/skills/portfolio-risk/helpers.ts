/**
 * Pure helpers for portfolio-risk-advisory: number formatters, report layout
 * builders, the analytic engines (allocation, optimization, risk, evaluation)
 * and operation resolution. Serialized into the sandbox preamble.
 */

export function fmtPct(v: any): string {
  return v == null ? "N/A" : (v * 100).toFixed(1) + "%";
}
export function fmtMoney(v: any): string {
  return v == null ? "N/A" : "$" + Number(v).toFixed(2);
}
export function fmtNum(v: any, d?: number): string {
  return v == null ? "N/A" : Number(v).toFixed(d || 2);
}
export function roundMoney(value: any): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

export function formatAllocation(result: any): string[] {
  const L: string[] = [];
  L.push("Total value: " + fmtMoney(result.totalValue));
  L.push("Risk tolerance: " + result.riskTolerance);
  if (result.expectedReturn !== null)
    L.push("Expected return: " + fmtPct(result.expectedReturn));
  L.push("Sharpe ratio: " + fmtNum(result.sharpeRatio));
  L.push("Max drawdown: " + fmtNum(result.maxDrawdown));
  const allocKeys = Object.keys(result.allocation || {});
  if (allocKeys.length) {
    L.push("");
    L.push("Allocation by asset class:");
    allocKeys.forEach(function (k) {
      L.push("  " + k + ": " + fmtPct(result.allocation[k]));
    });
  }
  L.push("");
  L.push(
    "Holdings: " +
      (result.holdings ? result.holdings.length : 0) +
      " positive-value holdings.",
  );
  return L;
}

export function formatWeights(result: any): string[] {
  const L: string[] = [];
  L.push("Objective: " + result.objective);
  const weightKeys = Object.keys(result.weights || {});
  if (weightKeys.length) {
    L.push("Allocation (starting):");
    weightKeys.forEach(function (k) {
      L.push("  " + k + ": " + fmtPct(result.weights[k]));
    });
  }
  L.push("Expected return: " + fmtPct(result.expectedReturn));
  L.push("Volatility: " + fmtPct(result.volatility));
  L.push("Sharpe ratio: " + fmtNum(result.sharpeRatio));
  const constraintKeys = Object.keys(result.constraints || {});
  if (constraintKeys.length) {
    L.push("Constraints applied:");
    constraintKeys.forEach(function (k) {
      const v = result.constraints[k];
      if (
        typeof v === "string" ||
        typeof v === "number" ||
        typeof v === "boolean"
      ) {
        L.push("  " + k + ": " + v);
      } else if (v && typeof v === "object") {
        L.push(
          "  " +
            k +
            ": " +
            Object.keys(v)
              .map(function (sk) {
                return sk + "=" + v[sk];
              })
              .join(", "),
        );
      }
    });
  }
  return L;
}

export function formatRisk(result: any): string[] {
  const L: string[] = [];
  L.push("Portfolio value: " + fmtMoney(result.portfolioValue));
  L.push("Confidence level: " + fmtPct(result.confidenceLevel));
  L.push(
    "Holding period: " +
      (result.holdingPeriod ? result.holdingPeriod + " days" : "N/A"),
  );
  const varKeys = Object.keys(result.results || {});
  if (varKeys.length) {
    L.push("");
    L.push("Risk metrics:");
    varKeys.forEach(function (k) {
      const metric = result.results[k];
      if (metric && typeof metric === "object" && "varAmount" in metric) {
        L.push("  " + k + ": VaR = " + fmtMoney(metric.varAmount));
      } else if (metric && typeof metric === "object") {
        L.push(
          "  " +
            k +
            ": " +
            Object.keys(metric)
              .map(function (mk) {
                return mk + "=" + metric[mk];
              })
              .join(", "),
        );
      }
    });
  }
  const weightEntries = Array.isArray(result.weights)
    ? result.weights
    : Object.values(result.weights || {});
  if (weightEntries.length) {
    L.push("");
    L.push("Weights:");
    (weightEntries as any[]).slice(0, 5).forEach(function (w: any) {
      L.push("  " + (w.symbol || "unknown") + ": " + fmtPct(w.weight));
    });
    if (weightEntries.length > 5)
      L.push("  ... and " + (weightEntries.length - 5) + " more.");
  }
  return L;
}

export function formatEvaluation(result: any): string[] {
  const L: string[] = [];
  const criteriaKeys = Object.keys(result.criteria || {});
  const weightKeys = Object.keys(result.weights || {});
  L.push(
    "Evaluated " + (result.scores ? result.scores.length : 0) + " investments.",
  );
  if (criteriaKeys.length) L.push("Criteria: " + criteriaKeys.join(", "));
  if (weightKeys.length)
    L.push(
      "Weights: " +
        weightKeys
          .map(function (k) {
            return k + " = " + result.weights[k];
          })
          .join(", "),
    );
  const ranked = result.ranked || [];
  if (ranked.length) {
    L.push("");
    L.push("Ranking (best first):");
    ranked.forEach(function (item: any) {
      L.push("  " + item.symbol + ": " + fmtNum(item.score, 4));
    });
  }
  return L;
}

export function formatNotice(result: any): string[] {
  const L: string[] = [];
  if (result.notice) L.push(result.notice);
  L.push("Source: " + result.source);
  return L;
}

export function analyzePortfolio(holdings: any, riskTolerance: any): any {
  const validHoldings = Array.isArray(holdings)
    ? holdings.filter((h: any) => h && Number(h.value ?? h.amount) > 0)
    : [];
  const totalValue = validHoldings.reduce(
    (sum: number, h: any) => sum + Number(h.value ?? h.amount),
    0,
  );
  const allocation: Record<string, number> = {};
  validHoldings.forEach((h: any) => {
    const assetClass = h.assetClass || h.class || "Unspecified";
    allocation[assetClass] =
      (allocation[assetClass] || 0) + Number(h.value ?? h.amount);
  });
  Object.keys(allocation).forEach((key) => {
    allocation[key] = totalValue > 0 ? allocation[key] / totalValue : 0;
  });
  const suppliedReturns = validHoldings.filter((h: any) =>
    Number.isFinite(Number(h.expectedReturn)),
  );
  const expectedReturn =
    totalValue > 0 && suppliedReturns.length
      ? suppliedReturns.reduce(
          (sum: number, h: any) =>
            sum + Number(h.expectedReturn) * Number(h.value ?? h.amount),
          0,
        ) / totalValue
      : null;
  const risk = riskTolerance || "unspecified";
  return {
    totalValue,
    allocation,
    risk,
    expectedReturn,
    sharpeRatio: null,
    maxDrawdown: null,
    holdings: validHoldings,
    riskTolerance: risk,
    source: "local-input",
    notice: validHoldings.length
      ? "Metrics are calculated only from supplied holdings; Sharpe ratio and drawdown require supplied return history."
      : "No positive-value holdings were supplied; no allocation or portfolio metrics were calculated.",
  };
}

export function optimizePortfolio(params: any): any {
  const {
    expectedReturns,
    covarianceMatrix,
    objective = "max-sharpe",
    constraints = {},
  } = params;
  const assets = Object.keys(expectedReturns || {});
  const weights: Record<string, number> = {};
  assets.forEach((a) => {
    weights[a] = assets.length ? 1 / assets.length : 0;
  });
  const suppliedReturns = assets.map((a) => Number(expectedReturns[a]));
  const expectedReturn =
    suppliedReturns.length && suppliedReturns.every(Number.isFinite)
      ? suppliedReturns.reduce((sum, value) => sum + value, 0) /
        suppliedReturns.length
      : null;
  const diagonal =
    covarianceMatrix && typeof covarianceMatrix === "object"
      ? assets.map((a) =>
          Number(
            (covarianceMatrix[a] && covarianceMatrix[a][a]) ??
              (covarianceMatrix[a] && covarianceMatrix[a][a + ":" + a]),
          ),
        )
      : [];
  const volatility =
    diagonal.length && diagonal.every(Number.isFinite)
      ? Math.sqrt(
          diagonal.reduce((sum, value) => sum + value, 0) / diagonal.length,
        )
      : null;
  const riskFreeRate = Number(params.riskFreeRate ?? 0);
  const sharpeRatio =
    expectedReturn !== null && volatility !== null && volatility > 0
      ? (expectedReturn - riskFreeRate) / volatility
      : null;
  return {
    weights,
    expectedReturn,
    volatility,
    sharpeRatio,
    objective,
    constraints,
    source: "supplied-input",
    notice: assets.length
      ? "Equal-weight starting allocation derived from supplied expected returns; no optimization service is connected."
      : "No expected returns were supplied; no allocation or performance metrics were calculated.",
  };
}

export function assessRisk(params: any): any {
  const portfolio = params.portfolio || params.holdings || [];
  let holdings = portfolio;
  if (
    portfolio &&
    typeof portfolio === "object" &&
    !Array.isArray(portfolio) &&
    Array.isArray(portfolio.holdings)
  ) {
    holdings = portfolio.holdings;
  }
  const values = holdings
    .map((p: any) => Number(p.value ?? p.amount ?? 0))
    .filter((value: number) => Number.isFinite(value) && value > 0);
  const portfolioValue =
    values.reduce((sum: number, value: number) => sum + value, 0) || null;
  const weights = portfolioValue
    ? holdings.map((p: any) => ({
        symbol: p.symbol || p.asset || "unknown",
        weight: Number(p.value ?? p.amount ?? 0) / portfolioValue,
      }))
    : [];
  const volatility = Number(params.volatility);
  const holdingPeriod = Number.isFinite(Number(params.holdingPeriod))
    ? Number(params.holdingPeriod)
    : null;
  const confidenceLevel = Number.isFinite(Number(params.confidenceLevel))
    ? Number(params.confidenceLevel)
    : null;
  const results: Record<string, any> = {};
  const hasVolatility =
    Number.isFinite(volatility) && volatility >= 0 && portfolioValue;
  if (
    params.methods?.includes("var-parametric") &&
    hasVolatility &&
    holdingPeriod !== null &&
    confidenceLevel !== null
  ) {
    const z =
      confidenceLevel >= 0.99 ? 2.326 : confidenceLevel >= 0.95 ? 1.645 : 1.282;
    results["var-parametric"] = {
      varAmount: roundMoney(
        portfolioValue * volatility * z * Math.sqrt(holdingPeriod / 252),
      ),
      confidenceLevel,
      holdingPeriod,
      method: "Supplied-volatility parametric estimate",
    };
  }
  if (params.methods?.includes("stress-test")) {
    const scenarios = Array.isArray(params.scenarios) ? params.scenarios : [];
    results["stress-test"] = scenarios.map((s: any) => ({
      name: s.name || "supplied-scenario",
      impact: Number.isFinite(Number(s.impact)) ? Number(s.impact) : null,
    }));
  }
  return {
    portfolioValue,
    weights,
    confidenceLevel: Number.isFinite(confidenceLevel) ? confidenceLevel : null,
    holdingPeriod: Number.isFinite(holdingPeriod) ? holdingPeriod : null,
    results,
    source: "supplied-input",
    notice: portfolioValue
      ? "Risk figures use only supplied portfolio values, volatility, and scenarios."
      : "No positive portfolio values were supplied; no risk metrics were calculated.",
  };
}

export function evaluateInvestment(params: any): any {
  const symbols = params.symbols || [];
  const criteria = params.criteria || {};
  const weights = params.weights || {};
  const scored = symbols.map((symbol: any) => {
    const symbolCriteria = criteria[symbol] || {};
    const entries = Object.entries(symbolCriteria).filter(([, value]) =>
      Number.isFinite(Number(value)),
    );
    const totalWeight = entries.reduce(
      (sum, [key]) => sum + (Number(weights[key]) || 0),
      0,
    );
    const score =
      entries.length && totalWeight > 0
        ? entries.reduce(
            (sum, [key, value]) =>
              sum + Number(value) * (Number(weights[key]) || 0),
            0,
          ) / totalWeight
        : null;
    return {
      symbol,
      score,
      factors: score === null ? null : Object.fromEntries(entries),
      source: score === null ? "insufficient-input" : "supplied-input",
    };
  });
  const ranked = scored
    .filter((item: any) => item.score !== null)
    .sort((a: any, b: any) => b.score - a.score);
  return {
    scores: scored,
    ranked,
    criteria,
    weights,
    source: "supplied-input",
    notice: ranked.length
      ? "Scores are weighted calculations from supplied criteria and weights."
      : "No numeric criteria were supplied; no ranking was produced.",
  };
}

export function buildPortfolioPresent(action: any, result: any): any[] {
  const lines: string[] = [];
  if (action === "analyze-portfolio") {
    lines.push("Portfolio Analysis");
    lines.push("=================");
    lines.push("");
    formatAllocation(result).forEach(function (l) {
      lines.push(l);
    });
  } else if (
    action === "optimize" ||
    action === "rebalance" ||
    action === "efficient-frontier" ||
    action === "risk-budgeting"
  ) {
    lines.push("Portfolio Optimization");
    lines.push("======================");
    lines.push("");
    formatWeights(result).forEach(function (l) {
      lines.push(l);
    });
  } else if (action === "risk-assessment" || action === "stress-test") {
    lines.push("Risk Assessment");
    lines.push("===============");
    lines.push("");
    formatRisk(result).forEach(function (l) {
      lines.push(l);
    });
  } else if (
    action === "evaluate" ||
    action === "factor-exposure" ||
    action === "scenario-analysis"
  ) {
    lines.push("Investment Evaluation");
    lines.push("=====================");
    lines.push("");
    formatEvaluation(result).forEach(function (l) {
      lines.push(l);
    });
  }
  lines.push("");
  formatNotice(result).forEach(function (l) {
    lines.push(l);
  });
  return [
    { id: "report", title: action, kind: "text", body: lines.join("\n") },
  ];
}

/** v9 §1.1 item 3: the Skill picks the operation from which declared inputs were supplied. */
export function resolvePortfolioOperation(
  input: Record<string, unknown>,
): string {
  const present = (v: unknown): boolean =>
    v != null && v !== "" && !(Array.isArray(v) && !v.length);
  const has = (...keys: string[]): boolean =>
    keys.some((k) => present(input[k]));
  if (has("scenarios")) return "scenario-analysis";
  if (has("methods", "confidenceLevel")) return "risk-assessment";
  if (has("criteria", "weights", "symbols")) return "evaluate";
  if (has("views")) return "efficient-frontier";
  if (has("objective", "constraints")) return "optimize";
  if (has("riskFreeRate")) return "risk-budgeting";
  if (has("holdings", "portfolio")) return "analyze-portfolio";
  return "analyze-portfolio";
}
