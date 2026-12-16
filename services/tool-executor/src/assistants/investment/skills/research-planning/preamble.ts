import {
  NL,
  SEARCH_TOOL,
  SUPPLIED_SOURCE,
  WEB_SOURCE,
} from './constants';
import {
  finiteNumber,
  fmtMoney,
  fmtPct,
  fmtNum,
} from './handlers/helpers';
import { runWebSearch } from './handlers/web-search';
import { filterSuppliedDocuments, searchResearch } from './handlers/search-research';
import { getDocument } from './handlers/document';
import {
  getAnalystEstimates,
  getEarningsCalendar,
  getEsgScores,
  monitorAlerts,
} from './handlers/providers';
import { createFinancialPlan, runProjection } from './handlers/planning';
import { buildPresent } from './handlers/build-present';
import { resolveOperation } from './handlers/resolve-operation';
import { mainHandler } from './handlers/main-handler';

function serFn(fn: Function): string {
  const src = String(fn).trim();
  if (/^(async\s+)?function\b/.test(src)) return src;
  return 'const ' + fn.name + ' = ' + src + ';';
}

function serData(name: string, value: unknown): string {
  return 'const ' + name + ' = ' + JSON.stringify(value) + ';';
}

const RESEARCH_PLANNING_PREAMBLE = [
  serData('NL', NL),
  serData('SEARCH_TOOL', SEARCH_TOOL),
  serData('SUPPLIED_SOURCE', SUPPLIED_SOURCE),
  serData('WEB_SOURCE', WEB_SOURCE),
  serFn(finiteNumber),
  serFn(fmtMoney),
  serFn(fmtPct),
  serFn(fmtNum),
  serFn(runWebSearch),
  serFn(filterSuppliedDocuments),
  serFn(searchResearch),
  serFn(getDocument),
  serFn(getAnalystEstimates),
  serFn(getEarningsCalendar),
  serFn(getEsgScores),
  serFn(monitorAlerts),
  serFn(createFinancialPlan),
  serFn(runProjection),
  serFn(buildPresent),
  serFn(resolveOperation),
  serFn(mainHandler),
].join('\n');

export { RESEARCH_PLANNING_PREAMBLE };
