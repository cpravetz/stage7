// @ts-nocheck
import { WORDS_PER_PAGE, MINUTES_PER_PAGE } from './constants';

export function buildScenes(parsed) {
  let runningPages = 0;
  return parsed.map(function (scene, index) {
    const actionWords = scene.action.join(' ').split(/\s+/).filter(Boolean).length;
    const dialogueWords = scene.dialogue.reduce(function (sum, d) { return sum + d.words; }, 0);
    const totalWords = actionWords + dialogueWords;
    const pages = Math.max(0.1, Math.round((totalWords / WORDS_PER_PAGE) * 100) / 100);
    const startPage = runningPages;
    runningPages += pages;
    const characterNames = Object.keys(scene.characters);
    return {
      number: index + 1,
      slug: scene.slug,
      timeOfDay: (scene.slug.match(/\b(DAY|NIGHT|DAWN|DUSK|MORNING|EVENING|CONTINUOUS|LATER)\b/i) || [])[0] || 'unspecified',
      interiorExterior: (scene.slug.match(/^(INT|EXT|EST|INT\.?\/EXT)/i) || [])[0] || 'unspecified',
      startPage: Math.round(startPage * 100) / 100,
      endPage: Math.round(runningPages * 100) / 100,
      pages: pages,
      minutes: Math.round(pages * MINUTES_PER_PAGE * 10) / 10,
      actionWords: actionWords,
      dialogueWords: dialogueWords,
      dialogueRatio: totalWords > 0 ? Math.round((dialogueWords / totalWords) * 1000) / 1000 : 0,
      exchangeCount: scene.dialogue.length,
      characters: characterNames,
      characterCount: characterNames.length,
      transitions: scene.transitions,
      openingLine: (scene.action[0] || (scene.dialogue[0] ? scene.dialogue[0].character + ': ' + (scene.dialogue[0].lines[0] || '') : '')).slice(0, 120),
    };
  });
}

export function computeTotals(scenes) {
  const totalWords = scenes.reduce(function (sum, s) { return sum + s.actionWords + s.dialogueWords; }, 0);
  const totalDialogueWords = scenes.reduce(function (sum, s) { return sum + s.dialogueWords; }, 0);
  const totalPages = Math.round(scenes.reduce(function (sum, s) { return sum + s.pages; }, 0) * 100) / 100;
  const estimatedRuntime = Math.round(totalPages * MINUTES_PER_PAGE * 10) / 10;
  const dialogueRatio = totalWords > 0 ? Math.round((totalDialogueWords / totalWords) * 1000) / 1000 : 0;
  return { totalWords, totalDialogueWords, totalPages, estimatedRuntime, dialogueRatio };
}

export function actFor(scene, totalPages, explicitActMarker) {
  if (explicitActMarker) return null;
  const f = totalPages > 0 ? scene.startPage / totalPages : 0;
  if (f < 0.25) return 1;
  if (f < 0.75) return 2;
  return 3;
}

export function buildActBreakdown(scenes, totalPages, explicitActMarker) {
  return [1, 2, 3].map(function (act) {
    const inAct = explicitActMarker ? [] : scenes.filter(function (s) { return actFor(s, totalPages, explicitActMarker) === act; });
    const pages = Math.round(inAct.reduce(function (sum, s) { return sum + s.pages; }, 0) * 100) / 100;
    return {
      act: act,
      sceneNumbers: inAct.map(function (s) { return s.number; }),
      sceneCount: inAct.length,
      pages: pages,
      pageShare: totalPages > 0 ? Math.round((pages / totalPages) * 100) : 0,
    };
  }).filter(function (a) { return a.sceneCount > 0; });
}
