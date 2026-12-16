// @ts-nocheck

export function buildReportLines(format, genre, audience, totalPages, targetPages, estimatedRuntime, minutesPerPage, dialogueRatio, totalWords, arc, actBreakdown, characterPresence, scenes, pacingFlags, recommendations, structureScore) {
  const reportLines = [];
  reportLines.push('Format: ' + format + '   Genre: ' + genre + '   Audience: ' + audience);
  reportLines.push('');
  reportLines.push('LENGTH');
  reportLines.push('  Scenes: ' + scenes.length + '   Pages: ' + totalPages + '   Target: ' + targetPages);
  reportLines.push('  Estimated runtime: ' + estimatedRuntime + ' min at ' + minutesPerPage + ' min/page');
  reportLines.push('  Dialogue share: ' + Math.round(dialogueRatio * 100) + '%   Words: ' + totalWords);
  reportLines.push('');
  reportLines.push('STRUCTURE  (' + arc.actBreakBasis + ')');
  reportLines.push('  Opening image     scene ' + arc.openingImage.sceneNumber + '  p.' + arc.openingImage.page + '  ' + arc.openingImage.sceneSlug);
  reportLines.push('  Inciting incident scene ' + arc.incitingIncident.sceneNumber + '  p.' + arc.incitingIncident.page + '  [' + arc.incitingIncident.basis + ']');
  reportLines.push('  Midpoint          scene ' + arc.midpoint.sceneNumber + '  p.' + arc.midpoint.page + '  [' + arc.midpoint.basis + ']');
  reportLines.push('  Climax            scene ' + arc.climax.sceneNumber + '  p.' + arc.climax.page + '  [' + arc.climax.basis + ']');
  reportLines.push('  Resolution        scene ' + arc.resolution.sceneNumber + '  p.' + arc.resolution.page);
  if (actBreakdown.length) {
    reportLines.push('');
    reportLines.push('ACTS');
    actBreakdown.forEach(function (a) {
      reportLines.push('  Act ' + a.act + ': ' + a.sceneCount + ' scene(s), ' + a.pages + ' pages (' + a.pageShare + '% of script), scenes ' + a.sceneNumbers.join(', '));
    });
  }
  reportLines.push('');
  reportLines.push('CHARACTER PRESENCE');
  if (characterPresence.length) {
    characterPresence.forEach(function (c) {
      reportLines.push('  ' + c.character + ': ' + c.words + ' spoken words across ' + c.scenes + ' scene(s), ' + Math.round(c.shareOfDialogue * 100) + '% of all dialogue');
    });
  } else {
    reportLines.push('  No dialogue detected in the script.');
  }
  reportLines.push('');
  reportLines.push('SCENE MAP');
  scenes.forEach(function (s) {
    reportLines.push('  ' + s.number + '. p.' + s.startPage + '-' + s.endPage + '  ' + s.pages + 'pp  ' + s.slug);
    reportLines.push('      ' + s.exchangeCount + ' exchange(s), ' + s.characterCount + ' character(s), ' + s.dialogueWords + ' dialogue words');
  });
  reportLines.push('');
  reportLines.push('FLAGS (' + pacingFlags.length + ')');
  if (pacingFlags.length === 0) {
    reportLines.push('  None.');
  } else {
    pacingFlags.forEach(function (f) {
      reportLines.push('  [' + f.severity.toUpperCase() + '] ' + f.message);
    });
  }
  reportLines.push('');
  reportLines.push('STRUCTURE SCORE: ' + structureScore.score + '/' + structureScore.max + ' (' + structureScore.rating + ')');
  reportLines.push('');
  reportLines.push('RECOMMENDATIONS');
  recommendations.forEach(function (r, i) { reportLines.push('  ' + (i + 1) + '. ' + r); });
  return reportLines;
}
