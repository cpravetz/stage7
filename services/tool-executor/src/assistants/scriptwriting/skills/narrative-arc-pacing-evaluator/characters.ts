// @ts-nocheck

export function buildCharacterPresence(scenes, parsed, totalDialogueWords) {
  const characterTotals = {};
  scenes.forEach(function (s) {
    s.characters.forEach(function (name) {
      if (!characterTotals[name]) characterTotals[name] = { character: name, words: 0, scenes: 0 };
    });
  });
  parsed.forEach(function (scene) {
    Object.keys(scene.characters).forEach(function (name) {
      characterTotals[name].words += scene.characters[name];
      characterTotals[name].scenes += 1;
    });
  });
  const characterPresence = Object.keys(characterTotals).map(function (name) {
    const entry = characterTotals[name];
    return {
      character: name,
      words: entry.words,
      scenes: entry.scenes,
      shareOfDialogue: totalDialogueWords > 0 ? Math.round((entry.words / totalDialogueWords) * 1000) / 1000 : 0,
    };
  }).sort(function (a, b) { return b.words - a.words; });
  return { characterPresence, characterTotals };
}

export function loadSharedCast(input, ctx) {
  const scriptId = String(input.scriptId || '').trim();
  const storedRoster = scriptId
    ? (function () {
        const r = ctx.store.load('characters/' + scriptId, []);
        return Array.isArray(r) ? r : [];
      })()
    : [];
  const rosterNames = storedRoster
    .map(function (r) { return String((r && (r.name || r.id)) || '').trim(); })
    .filter(Boolean);
  return { scriptId, rosterNames };
}
