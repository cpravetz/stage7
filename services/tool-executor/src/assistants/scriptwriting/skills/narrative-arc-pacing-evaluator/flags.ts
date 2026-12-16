// @ts-nocheck

export function buildFlags(scenes, rosterNames, spokenNames, scriptId, totalWords, totalDialogueWords, targetPages, totalPages, arc) {
  const pacingFlags = [];
  function flag(severity, code, message, sceneRef) {
    pacingFlags.push({ severity: severity, code: code, message: message, sceneNumber: sceneRef || null });
  }

  const unheardCast = rosterNames.filter(function (name) { return !spokenNames.has(name.toUpperCase()); });
  if (unheardCast.length) {
    flag('info', 'unspoken-cast', 'Shared cast member(s) ' + unheardCast.join(', ') + ' never speak in this script. Give them a line, or drop them from the Script ID ' + scriptId + ' cast.');
  }

  scenes.forEach(function (s) {
    if (s.pages > 3) {
      flag('warn', 'long-scene', 'Scene ' + s.number + ' (' + s.slug + ') runs ' + s.pages + ' pages. Scenes past three pages usually lose momentum; consider splitting at a location or time change.', s.number);
    }
    if (s.pages < 0.4 && s.number !== scenes.length) {
      flag('info', 'short-scene', 'Scene ' + s.number + ' (' + s.slug + ') is only ' + s.pages + ' pages. Very short scenes read as beats rather than scenes; make sure it is not a fragment of the neighbouring scene.', s.number);
    }
    if (s.characterCount === 0) {
      flag('warn', 'no-dialogue', 'Scene ' + s.number + ' (' + s.slug + ') has no dialogue. Confirm this is deliberate exposition or atmosphere.', s.number);
    }
    if (s.characterCount === 1 && s.pages > 1.5) {
      flag('info', 'monologue', 'Scene ' + s.number + ' is a single-speaker scene of ' + s.pages + ' pages. Long monologues are hard to sustain on screen.', s.number);
    }
    if (s.interiorExterior === 'unspecified') {
      flag('warn', 'unclear-slug', 'Scene ' + s.number + ' has no INT./EXT. heading, so it will not read as a scene boundary in standard format.', s.number);
    }
  });

  const dialogueRatio = totalWords > 0 ? Math.round((totalDialogueWords / totalWords) * 1000) / 1000 : 0;
  if (dialogueRatio < 0.25) {
    flag('warn', 'exposition-heavy', 'Only ' + Math.round(dialogueRatio * 100) + '% of the words are spoken. Very low dialogue ratios read as narration or treatment rather than script.');
  }
  if (dialogueRatio > 0.85) {
    flag('info', 'dialogue-heavy', 'Only ' + Math.round((1 - dialogueRatio) * 100) + '% of the words are action. The staging is doing almost no work.');
  }
  if (scenes.length < 3) {
    flag('warn', 'too-few-scenes', 'The script resolves into ' + scenes.length + ' scene(s). A three-act structure needs at least three to place act breaks.');
  }
  if (targetPages > 0) {
    const delta = Math.round((totalPages - targetPages) * 10) / 10;
    if (Math.abs(delta) > 2) {
      flag(delta > 0 ? 'warn' : 'info', delta > 0 ? 'over-length' : 'under-length',
        'Script is ' + totalPages + ' pages against a ' + targetPages + '-page target (' + (delta > 0 ? 'over by ' : 'under by ') + Math.abs(delta) + ' pages).');
    }
  }
  if (arc.climax.sceneNumber === scenes[0].number) {
    flag('warn', 'single-scene-structure', 'Climax and inciting incident both resolve to scene 1; there is no act structure to evaluate.');
  }
  if (arc.midpoint.sceneNumber === arc.climax.sceneNumber) {
    flag('info', 'no-midpoint', 'Midpoint and climax resolve to the same scene (' + arc.midpoint.sceneNumber + '); the second half has no turning point of its own.');
  }

  return { pacingFlags, unheardCast };
}
