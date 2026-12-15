/**
 * Lyric prosody evaluation helpers. Pure functions over the lyric text so they
 * can be serialized into the sandbox preamble (see prosody-evaluation-preamble).
 *
 * The preamble-injected globals `SECTION_LABEL`, `SECTION_BOUNDARY`,
 * `estimateSyllables`, `endSyllables`, and `rhymeKey` are declared at the top of
 * songwriting-prosody.ts. Keep the in-sandbox names in sync when renaming.
 */

// Preamble-injected globals: these are `const`/`function` declarations in the
// sandbox IIFE scope (see PROSODY_PREAMBLE), referenced here as free identifiers
// so the serialized helper bodies resolve them at runtime.
declare const SECTION_LABEL: RegExp;
declare const SECTION_BOUNDARY: RegExp;
declare function estimateSyllables(word: string): number;
declare function endSyllables(line: string): number[];
declare function rhymeKey(line: string): string;

interface SectionMarker {
  label: string;
  beforeLine: number;
}

interface LineMetric {
  line: number;
  text: string;
  words: number;
  syllables: number;
  deltaFromTarget: number;
  rhymeKey: string;
  endSyllables: number[];
}

interface RhymePair {
  lines: number[];
  rhyme: string;
  type: string;
}

export interface ProsodyEvaluation {
  id: string;
  draftId: unknown;
  genre: string;
  structure: string;
  targetMeter: number;
  lineCount: number;
  sectionCount: number;
  sections: SectionMarker[];
  averageSyllablesPerLine: number;
  meterDeviation: number;
  meterVariance: number;
  meterConsistency: number;
  rhymePairs: RhymePair[];
  rhymePairCount: number;
  refrainLines: string[];
  lineMetrics: LineMetric[];
  themeWords: string[];
  recommendations: string[];
  source: string;
  createdAt: string;
}

export interface ProsodyInputs {
  lyrics: string;
  genre: string;
  structure: string;
  targetMeter: number;
  draftId: unknown;
}

export function splitLyricSections(lyrics: string): {
  sectionMarkers: SectionMarker[];
  lyricLines: string[];
} {
  const rawLines = lyrics.split(/\r?\n/);
  const sectionMarkers: SectionMarker[] = [];
  const lyricLines: string[] = [];
  rawLines.forEach(function (line: string) {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (SECTION_LABEL.test(trimmed)) {
      sectionMarkers.push({
        label: trimmed.replace(/^[\[(]|[:\])]?\s*$/g, '').trim() || trimmed,
        beforeLine: lyricLines.length + 1,
      });
      return;
    }
    lyricLines.push(trimmed);
  });
  return { sectionMarkers, lyricLines };
}

export function computeLineMetrics(lyricLines: string[], targetMeter: number): LineMetric[] {
  return lyricLines.map(function (line: string, index: number) {
    const words = line.split(/\s+/).filter(Boolean);
    const syllables = words.reduce(function (sum: number, word: string) {
      return sum + estimateSyllables(word);
    }, 0);
    return {
      line: index + 1,
      text: line,
      words: words.length,
      syllables: syllables,
      deltaFromTarget: syllables - targetMeter,
      rhymeKey: rhymeKey(line),
      endSyllables: endSyllables(line),
    };
  });
}

export function computeRhymePairs(lineMetrics: LineMetric[]): RhymePair[] {
  const rhymePairs: RhymePair[] = [];
  for (let i = 0; i < lineMetrics.length; i += 1) {
    for (let j = i + 1; j < lineMetrics.length; j += 1) {
      const a = lineMetrics[i];
      const b = lineMetrics[j];
      if (a.rhymeKey.length < 3 || a.rhymeKey !== b.rhymeKey) continue;
      if (SECTION_BOUNDARY.test(a.text) || a.text.toLowerCase() === b.text.toLowerCase()) continue;
      rhymePairs.push({ lines: [a.line, b.line], rhyme: a.rhymeKey, type: 'full' });
    }
  }
  return rhymePairs;
}

export function collectThemeWords(lyricLines: string[]): string[] {
  const repeatedWords: Record<string, number> = {};
  lyricLines.forEach(function (line) {
    line.toLowerCase().replace(/[^a-z']/g, ' ').split(/\s+/).forEach(function (word) {
      if (word.length > 3) repeatedWords[word] = (repeatedWords[word] || 0) + 1;
    });
  });
  return Object.keys(repeatedWords)
    .filter(function (w) { return repeatedWords[w] > 1; })
    .sort(function (a, b) { return repeatedWords[b] - repeatedWords[a]; })
    .slice(0, 8);
}

export function computeProsodyRecommendations(params: {
  meterConsistency: number;
  targetMeter: number;
  rhymePairs: RhymePair[];
  lyricLines: string[];
  themeWords: string[];
  lineMetrics: LineMetric[];
}): string[] {
  const { meterConsistency, targetMeter, rhymePairs, lyricLines, themeWords, lineMetrics } = params;
  const recommendations: string[] = [];
  if (meterConsistency < 0.5) {
    recommendations.push(
      'Only ' + Math.round(meterConsistency * 100) + '% of lines sit within two syllables of the ' + targetMeter
      + '-syllable target. Vary line length deliberately or set a targetMeter that matches how you intend to sing it.',
    );
  }
  if (rhymePairs.length === 0) {
    recommendations.push(
      'No end rhymes were detected across ' + lyricLines.length
      + ' lyric lines. Add a deliberate rhyme scheme or use slant rhyme intentionally.',
    );
  }
  if (themeWords.length === 0) {
    recommendations.push('No word repeats across the lyric, so there is no recurring vocabulary to hook into. Reinforce the central image.');
  }
  if (lyricLines.length < 4) {
    recommendations.push(
      'Only ' + lyricLines.length
      + ' lyric line(s) supplied; at least four are needed before meter and rhyme say anything about the song.',
    );
  }
  const longest = lineMetrics.reduce(function (a, b) { return b.syllables > a.syllables ? b : a; }, lineMetrics[0]);
  const shortest = lineMetrics.reduce(function (a, b) { return b.syllables < a.syllables ? b : a; }, lineMetrics[0]);
  if (longest.syllables - shortest.syllables > targetMeter) {
    recommendations.push(
      'Line lengths range from ' + shortest.syllables + ' to ' + longest.syllables + ' syllables (line ' + longest.line
      + ' is the outlier). Even that spread is singable; more than a target-meter gap usually is not.',
    );
  }
  if (recommendations.length === 0) {
    recommendations.push('Meter, rhyme signal and thematic vocabulary are all present and consistent enough to carry into a melodic pass.');
  }
  return recommendations;
}

export function evaluateLyricProsody(input: ProsodyInputs): ProsodyEvaluation {
  const { sectionMarkers, lyricLines } = splitLyricSections(input.lyrics);
  const lineMetrics = computeLineMetrics(lyricLines, input.targetMeter);
  const rhymePairs = computeRhymePairs(lineMetrics);
  const syllableCounts = lineMetrics.map(function (m) { return m.syllables; });
  const averageSyllables = syllableCounts.reduce(function (s, v) { return s + v; }, 0) / syllableCounts.length;
  const meterVariance = syllableCounts.reduce(
    function (s, v) { return s + Math.pow(v - input.targetMeter, 2); }, 0,
  ) / syllableCounts.length;
  const meterDeviation = Math.sqrt(meterVariance);
  const withinTarget = syllableCounts.filter(function (v) { return Math.abs(v - input.targetMeter) <= 2; }).length;
  const meterConsistency = Math.round((withinTarget / syllableCounts.length) * 1000) / 1000;
  const themeWords = collectThemeWords(lyricLines);
  const refrainLines: string[] = [];
  lyricLines.forEach(function (line) {
    if (SECTION_BOUNDARY.test(line) && refrainLines.indexOf(line) === -1) refrainLines.push(line);
  });
  const recommendations = computeProsodyRecommendations({
    meterConsistency,
    targetMeter: input.targetMeter,
    rhymePairs,
    lyricLines,
    themeWords,
    lineMetrics,
  });
  return {
    id: 'song_eval_' + Date.now(),
    draftId: input.draftId || null,
    genre: input.genre,
    structure: input.structure,
    targetMeter: input.targetMeter,
    lineCount: lyricLines.length,
    sectionCount: sectionMarkers.length,
    sections: sectionMarkers,
    averageSyllablesPerLine: Math.round(averageSyllables * 10) / 10,
    meterDeviation: Math.round(meterDeviation * 100) / 100,
    meterVariance: Math.round(meterVariance * 100) / 100,
    meterConsistency: meterConsistency,
    rhymePairs: rhymePairs,
    rhymePairCount: rhymePairs.length,
    refrainLines: refrainLines,
    lineMetrics: lineMetrics,
    themeWords: themeWords,
    recommendations: recommendations,
    source: 'local',
    createdAt: new Date().toISOString(),
  };
}

export function buildProsodyReport(evaluation: ProsodyEvaluation): string {
  const reportLines: string[] = [];
  reportLines.push(
    'Genre: ' + evaluation.genre + '   Structure: ' + evaluation.structure
    + '   Target meter: ' + evaluation.targetMeter + ' syllables/line',
  );
  reportLines.push('Lyric lines: ' + evaluation.lineCount + '   Section labels: ' + evaluation.sectionCount);
  reportLines.push(
    'Average syllables per line: ' + evaluation.averageSyllablesPerLine
    + '   Std deviation: ' + evaluation.meterDeviation,
  );
  reportLines.push('Lines within 2 syllables of target: ' + Math.round(evaluation.meterConsistency * 100) + '%');
  reportLines.push('');
  reportLines.push('LINE METRICS');
  evaluation.lineMetrics.forEach(function (m) {
    reportLines.push('  ' + String(m.line).padStart(3) + '. ' + String(m.syllables).padStart(2) + ' syl  ' + m.text);
  });
  reportLines.push('');
  reportLines.push('RHYME (' + evaluation.rhymePairs.length + ' pair(s))');
  if (evaluation.rhymePairs.length === 0) {
    reportLines.push('  None detected.');
  } else {
    evaluation.rhymePairs.forEach(function (p) {
      reportLines.push('  lines ' + p.lines[0] + ' & ' + p.lines[1] + ' -> -' + p.rhyme);
    });
  }
  if (evaluation.refrainLines.length) {
    reportLines.push('');
    reportLines.push('HOOK / REFRAIN LINES');
    evaluation.refrainLines.forEach(function (l) { reportLines.push('  ' + l); });
  }
  reportLines.push('');
  reportLines.push('RECURRING VOCABULARY');
  reportLines.push(evaluation.themeWords.length ? '  ' + evaluation.themeWords.join(', ') : '  None - no word repeats.');
  reportLines.push('');
  reportLines.push('RECOMMENDATIONS');
  evaluation.recommendations.forEach(function (r, i) { reportLines.push('  ' + (i + 1) + '. ' + r); });
  return reportLines.join('\n');
}
