import { THEMES } from '../data/themes';
import { GENRE_MUSIC } from '../data/genre-music';
import { STRUCTURES, ROLE_PURPOSE, roleOf } from '../data/structures';
import {
  VERSE_A, VERSE_B, CHORUS_SETS, BRIDGE_LINES,
  INTRO_LINES, OUTRO_LINES, SECTION_LABEL, SECTION_BOUNDARY
} from '../data/templates';
import {
  estimateSyllables, endSyllables, rhymeKey as prosodyRhymeKey
} from './prosody-helpers';
import {
  splitLyricSections,
  computeLineMetrics,
  computeRhymePairs,
  collectThemeWords,
  computeProsodyRecommendations,
  evaluateLyricProsody,
  buildProsodyReport,
} from './prosody-evaluation';
import {
  syllables, fill, endWord, rhymeKey, schemeFor
} from './co-creation-helpers';

function serFn(fn: Function): string {
  const src = String(fn).trim();
  if (/^(async\s+)?function\b/.test(src)) return src;
  return 'const ' + fn.name + ' = ' + src + ';';
}

function serData(name: string, value: any): string {
  return 'const ' + name + ' = ' + JSON.stringify(value) + ';';
}

function serRegex(name: string, regex: RegExp): string {
  return 'const ' + name + ' = ' + regex.toString() + ';';
}

function serObj(name: string, value: Record<string, any>): string {
  const parts = Object.entries(value).map(function (entry) {
    const key = entry[0];
    const v = entry[1];
    return JSON.stringify(key) + ': ' + (typeof v === 'function' ? String(v) : JSON.stringify(v));
  });
  return 'const ' + name + ' = {' + parts.join(', ') + '};';
}

export const PROSODY_PREAMBLE = [
  serRegex('SECTION_LABEL', SECTION_LABEL),
  serRegex('SECTION_BOUNDARY', SECTION_BOUNDARY),
  serFn(estimateSyllables),
  serFn(endSyllables),
  serFn(prosodyRhymeKey),
  serFn(splitLyricSections),
  serFn(computeLineMetrics),
  serFn(computeRhymePairs),
  serFn(collectThemeWords),
  serFn(computeProsodyRecommendations),
  serFn(evaluateLyricProsody),
  serFn(buildProsodyReport),
].join('\n');

export const CO_CREATION_PREAMBLE = [
  serData('THEMES', THEMES),
  serData('GENRE_MUSIC', GENRE_MUSIC),
  serData('STRUCTURES', STRUCTURES),
  serData('ROLE_PURPOSE', ROLE_PURPOSE),
  serFn(roleOf),
  serData('VERSE_A', VERSE_A),
  serData('VERSE_B', VERSE_B),
  serData('CHORUS_SETS', CHORUS_SETS),
  serData('BRIDGE_LINES', BRIDGE_LINES),
  serData('INTRO_LINES', INTRO_LINES),
  serData('OUTRO_LINES', OUTRO_LINES),
  serRegex('SECTION_BOUNDARY', SECTION_BOUNDARY),
  serFn(syllables),
  serFn(fill),
  serFn(endWord),
  serFn(rhymeKey),
  serFn(schemeFor),
].join('\n');
