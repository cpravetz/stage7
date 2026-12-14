import { THEMES } from '../data/themes';
import { GENRE_MUSIC } from '../data/genre-music';
import { STRUCTURES, ROLE_PURPOSE, roleOf } from '../data/structures';
import {
  VERSE_A, VERSE_B, CHORUS_SETS, BRIDGE_LINES,
  INTRO_LINES, OUTRO_LINES, SECTION_BOUNDARY
} from '../data/templates';

export function syllables(text: string): number {
  const words = String(text).toLowerCase().replace(/[^a-z']/g, ' ').split(/\s+/).filter(Boolean);
  return words.reduce(function (sum, w) {
    const groups = w.match(/[aeiouy]+/g);
    let c = groups ? groups.length : 1;
    if (w.endsWith('e') && !w.endsWith('le') && c > 1) c -= 1;
    return sum + Math.max(1, c);
  }, 0);
}

export function fill(template: string, rhyme: string, pick: (list: string[]) => string, bank: typeof THEMES.love): string {
  return template.replace(/\{\{(\w+)\}\}/g, function (_, slot) {
    if (slot === 'r') return rhyme;
    if (slot === 'n') return pick(bank.nouns);
    if (slot === 'v') return pick(bank.verbs);
    if (slot === 'p') return pick(bank.places);
    if (slot === 't') return pick(bank.times);
    return slot;
  });
}

export function endWord(line: string): string {
  const words = String(line).split(/\s+/).filter(Boolean);
  return words.length ? words[words.length - 1].toLowerCase() : '';
}

export function rhymeKey(word: string): string {
  const clean = String(word).toLowerCase().replace(/[^a-z]/g, '');
  return clean.length >= 2 ? clean.slice(-2) : clean;
}

export function schemeFor(lines: string[]): string {
  const map: Record<string, string> = {};
  const letters = 'ABCDEFGH';
  return lines.map(function (line) {
    const key = rhymeKey(endWord(line));
    if (key.length < 2) return '-';
    if (map[key] === undefined) {
      map[key] = letters[Object.keys(map).length % letters.length];
    }
    return map[key];
  }).join(' ');
}

export { THEMES, GENRE_MUSIC, STRUCTURES, ROLE_PURPOSE, roleOf };
export { VERSE_A, VERSE_B, CHORUS_SETS, BRIDGE_LINES, INTRO_LINES, OUTRO_LINES, SECTION_BOUNDARY };
