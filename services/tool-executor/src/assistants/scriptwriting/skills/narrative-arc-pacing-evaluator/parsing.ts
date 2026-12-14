// @ts-nocheck

export const isSlug = (t) => /^(INT|EXT|EST|INT\.?\/EXT|I\/E)[.\s]/i.test(t);

export const isTransition = (t) => /(TO:|CUT TO:|BACK TO:)$/.test(t) || /^(FADE (IN|OUT|TO)|CUT TO|DISSOLVE TO|SMASH CUT TO|MATCH CUT TO|WIPE TO|JUMP CUT TO)$/i.test(t);

export const isAllCaps = (t) => t === t.toUpperCase() && /[A-Z]/.test(t);

export const isParenthetical = (t) => /^\(.*\)$/.test(t) && t.length <= 70;

export const isCharacterCue = (t) => {
  if (t.length > 45) return false;
  if (isTransition(t)) return false;
  if (isAllCaps(t) && /[A-Z]{2,}/.test(t) && !/[.!?]/.test(t)) return true;
  return false;
};

export function parseScreenplay(text) {
  const raw = text.split(/\r?\n/);
  const scenes = [];
  let current = null;

  function openScene(slug) {
    current = { slug: slug, action: [], dialogue: [], transitions: [], characters: {} };
    scenes.push(current);
    return current;
  }
  function nextNonEmpty(from) {
    for (let k = from; k < raw.length; k++) { if (raw[k].trim()) return { text: raw[k].trim(), index: k }; }
    return null;
  }

  let i = 0;
  while (i < raw.length) {
    const trimmed = raw[i].trim();
    if (!trimmed) { i++; continue; }

    if (isSlug(trimmed)) {
      openScene(trimmed.toUpperCase());
      i++;
      continue;
    }
    if (isTransition(trimmed)) {
      if (!current) openScene('(no scene heading)');
      current.transitions.push(trimmed);
      i++;
      continue;
    }

    const lookAhead = nextNonEmpty(i + 1);
    if (isCharacterCue(trimmed) && lookAhead && !isAllCaps(lookAhead.text) && !isSlug(lookAhead.text) && !isTransition(lookAhead.text)) {
      if (!current) openScene('(no scene heading)');
      const speaker = trimmed.replace(/\((?:V\.?O\.?|O\.?S\.?|C\.?O\.?)\)/gi, '').trim();
      let parenthetical = null;
      let cursor = i + 1;
      if (isParenthetical(raw[cursor] ? raw[cursor].trim() : '')) {
        parenthetical = raw[cursor].trim();
        cursor++;
      }
      const spoken = [];
      while (cursor < raw.length && raw[cursor].trim()) {
        const line = raw[cursor].trim();
        if (isSlug(line) || isTransition(line) || isParenthetical(line)) break;
        spoken.push(line);
        cursor++;
      }
      current.dialogue.push({ character: speaker, parenthetical: parenthetical, lines: spoken, words: spoken.join(' ').split(/\s+/).filter(Boolean).length });
      current.characters[speaker] = (current.characters[speaker] || 0) + spoken.join(' ').split(/\s+/).filter(Boolean).length;
      i = cursor;
      continue;
    }

    if (!current) openScene('(no scene heading)');
    const actionRun = [];
    while (i < raw.length && raw[i].trim()) {
      const line = raw[i].trim();
      if (isSlug(line) || isTransition(line)) break;
      if (isCharacterCue(line) && isParenthetical(raw[i + 1] ? raw[i + 1].trim() : '')) break;
      actionRun.push(line);
      i++;
    }
    current.action.push(actionRun.join(' '));
  }

  if (!scenes.length) openScene('(empty script)');
  return scenes;
}
