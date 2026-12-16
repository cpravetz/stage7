// @ts-nocheck
import { WORDS_PER_PAGE, MINUTES_PER_PAGE, INCITING_MARKERS, DECISIVE_MARKERS } from './constants';
import { isSlug, isTransition, isAllCaps, isParenthetical, isCharacterCue, parseScreenplay } from './parsing';
import { buildScenes, computeTotals, actFor, buildActBreakdown } from './scenes';
import { sceneAtPageFraction, detectBeat, beatRef, buildArc } from './beats';
import { buildCharacterPresence, loadSharedCast } from './characters';
import { buildFlags } from './flags';
import { buildRecommendations } from './recommendations';
import { computeStructureScore } from './scoring';
import { buildPacing } from './pacing';
import { buildReportLines } from './report';
import { buildEvaluation } from './evaluation';
import { mainHandler } from './handler-core';

function serFn(fn) {
  const src = String(fn).trim();
  if (/^(async\s+)?function\b/.test(src)) return src;
  return 'const ' + fn.name + ' = ' + src + ';';
}

function serData(name, value) {
  return 'const ' + name + ' = ' + JSON.stringify(value) + ';';
}

function serRegex(name, regex) {
  return 'const ' + name + ' = ' + regex.toString() + ';';
}

export const NARRATIVE_ARC_PACING_PREAMBLE = [
  serData('WORDS_PER_PAGE', WORDS_PER_PAGE),
  serData('MINUTES_PER_PAGE', MINUTES_PER_PAGE),
  serRegex('INCITING_MARKERS', INCITING_MARKERS),
  serRegex('DECISIVE_MARKERS', DECISIVE_MARKERS),
  serFn(isSlug),
  serFn(isTransition),
  serFn(isAllCaps),
  serFn(isParenthetical),
  serFn(isCharacterCue),
  serFn(parseScreenplay),
  serFn(buildScenes),
  serFn(computeTotals),
  serFn(actFor),
  serFn(buildActBreakdown),
  serFn(sceneAtPageFraction),
  serFn(detectBeat),
  serFn(beatRef),
  serFn(buildArc),
  serFn(buildCharacterPresence),
  serFn(loadSharedCast),
  serFn(buildFlags),
  serFn(buildRecommendations),
  serFn(computeStructureScore),
  serFn(buildPacing),
  serFn(buildReportLines),
  serFn(buildEvaluation),
  serFn(mainHandler),
].join('\n');
