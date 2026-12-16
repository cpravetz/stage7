import {
  GENRE_CONVENTIONS,
  resolveGenreConventions,
  pacingFindings,
  outlineFindings,
  collectMarketFindings,
  scoreReadiness,
  buildMarketReport,
} from './helpers';

function serFn(fn: Function): string {
  const src = String(fn).trim();
  if (/^(async\s+)?function\b/.test(src)) return src;
  return 'const ' + fn.name + ' = ' + src + ';';
}

export const GENRE_MARKET_PREAMBLE = [
  'const GENRE_CONVENTIONS = ' + JSON.stringify(GENRE_CONVENTIONS) + ';',
  serFn(resolveGenreConventions),
  serFn(pacingFindings),
  serFn(outlineFindings),
  serFn(collectMarketFindings),
  serFn(scoreReadiness),
  serFn(buildMarketReport),
].join('\n');
