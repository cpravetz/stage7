// @ts-nocheck
import { WORDS_PER_PAGE, MINUTES_PER_PAGE } from './constants';

export function buildEvaluation(format, genre, audience, targetDuration, arc, pacing, scenes, scriptId, rosterNames, unheardCast, characterPresence, pacingFlags, recommendations, structureScore) {
  return {
    id: 'nap_' + Date.now(),
    format: format,
    genre: genre,
    audience: audience,
    targetDuration: targetDuration || null,
    parseAssumptions: {
      wordsPerPage: WORDS_PER_PAGE,
      minutesPerPage: MINUTES_PER_PAGE,
      actBreaks: arc.actBreakBasis,
      note: arc.actBreakNote,
    },
    pacing: pacing,
    arc: arc,
    scenes: scenes,
    scriptId: scriptId || null,
    castFromStore: scriptId
      ? { roster: rosterNames, notInScript: unheardCast }
      : null,
    characterPresence: characterPresence,
    pacingFlags: pacingFlags,
    recommendations: recommendations,
    structureScore: structureScore,
    score: structureScore.rating,
    generatedAt: new Date().toISOString(),
  };
}
