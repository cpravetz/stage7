import { serializePreamble } from "../../../../adk/code-skill-factory/preamble-serializer";
import {
  fmtPct,
  fmtMoney,
  fmtNum,
  roundMoney,
  formatAllocation,
  formatWeights,
  formatRisk,
  formatEvaluation,
  formatNotice,
  analyzePortfolio,
  optimizePortfolio,
  assessRisk,
  evaluateInvestment,
  buildPortfolioPresent,
  resolvePortfolioOperation,
} from "./helpers";

/** Preamble for the portfolio-risk-advisory skill. */
export const PORTFOLIO_RISK_PREAMBLE = serializePreamble([
  fmtPct,
  fmtMoney,
  fmtNum,
  roundMoney,
  formatAllocation,
  formatWeights,
  formatRisk,
  formatEvaluation,
  formatNotice,
  analyzePortfolio,
  optimizePortfolio,
  assessRisk,
  evaluateInvestment,
  buildPortfolioPresent,
  resolvePortfolioOperation,
]);
