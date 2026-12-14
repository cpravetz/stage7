// @ts-nocheck
import { MINUTES_PER_PAGE } from './constants';
import { parseScreenplay } from './parsing';
import { buildScenes, computeTotals, buildActBreakdown } from './scenes';
import { buildArc } from './beats';
import { buildCharacterPresence, loadSharedCast } from './characters';
import { buildFlags } from './flags';
import { buildRecommendations } from './recommendations';
import { computeStructureScore } from './scoring';
import { buildPacing } from './pacing';
import { buildReportLines } from './report';
import { buildEvaluation } from './evaluation';

export function mainHandler(input, ctx) {
  const script = String(input.script || '');
  const format = String(input.format || 'script');
  const genre = String(input.genre || 'drama');
  const audience = String(input.audience || 'general');
  const targetDuration = Number(input.targetDuration || 0);
  const pageTarget = String(input.pageTarget || '110');

  if (!script.trim()) {
    return {
      success: false,
      error: 'No script was supplied to evaluate.',
      data: null,
      present: [
        {
          id: 'missing-script',
          title: 'Nothing to evaluate',
          kind: 'text',
          body: 'Paste the script text you want evaluated into the Script field, then run the Skill again.',
        },
      ],
    };
  }

  const parsed = parseScreenplay(script);
  const scenes = buildScenes(parsed);
  const { totalWords, totalDialogueWords, totalPages, estimatedRuntime, dialogueRatio } = computeTotals(scenes);

  const pageTargetNumber = Number(pageTarget) || 110;
  const targetPages = targetDuration > 0 ? Math.round((targetDuration / MINUTES_PER_PAGE) * 100) / 100 : pageTargetNumber;

  const { arc, explicitActMarker } = buildArc(scenes, script, totalPages);
  const actBreakdown = buildActBreakdown(scenes, totalPages, explicitActMarker);

  const { characterPresence, characterTotals } = buildCharacterPresence(scenes, parsed, totalDialogueWords);
  const { scriptId, rosterNames } = loadSharedCast(input, ctx);
  const spokenNames = new Set(Object.keys(characterTotals).map(function (name) { return name.toUpperCase(); }));

  const { pacingFlags, unheardCast } = buildFlags(scenes, rosterNames, spokenNames, scriptId, totalWords, totalDialogueWords, targetPages, totalPages, arc);
  const recommendations = buildRecommendations(pacingFlags, explicitActMarker, arc, scenes.length);
  const structureScore = computeStructureScore(scenes, pacingFlags, totalPages, targetPages);

  const pacing = buildPacing(scenes, totalPages, targetPages, estimatedRuntime, totalWords, targetDuration, dialogueRatio, actBreakdown);

  const reportLines = buildReportLines(format, genre, audience, totalPages, targetPages, estimatedRuntime, MINUTES_PER_PAGE, dialogueRatio, totalWords, arc, actBreakdown, characterPresence, scenes, pacingFlags, recommendations, structureScore);

  const evaluation = buildEvaluation(format, genre, audience, targetDuration, arc, pacing, scenes, scriptId, rosterNames, unheardCast, characterPresence, pacingFlags, recommendations, structureScore);

  const store = ctx.store.load('narrative-arc-pacing', []);
  store.push(evaluation);
  ctx.store.save('narrative-arc-pacing', store);

  const present = [
    {
      id: 'pacing-report',
      title: 'Narrative Arc & Pacing Evaluation',
      kind: 'text',
      body: reportLines.join('\n'),
    },
  ];
  return {
    success: true,
    data: { ...evaluation, present },
    present,
  };
}
