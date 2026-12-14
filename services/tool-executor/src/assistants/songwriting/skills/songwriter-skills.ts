// Type declarations for preamble-injected variables (sandbox runtime)
// These are declared via the preamble option in createDeclarativeCodeSkill
// and exist in the sandbox IIFE closure scope at runtime.
declare const SECTION_LABEL: RegExp;
declare const SECTION_BOUNDARY: RegExp;
declare function estimateSyllables(value: string): number;
declare function endSyllables(line: string): number[];
declare function rhymeKey(line: string): string;

declare const THEMES: Record<string, { nouns: string[]; verbs: string[]; places: string[]; times: string[]; rhyme: string[][] }>;
declare const GENRE_MUSIC: Record<string, { key: string; meter: string; tempo: string; progressions: string[][]; linesPerSection: number }>;
declare const STRUCTURES: Record<string, string[]>;
declare const ROLE_PURPOSE: Record<string, string>;
declare const VERSE_A: string[];
declare const VERSE_B: string[];
declare const CHORUS_SETS: string[][];
declare const BRIDGE_LINES: string[];
declare const INTRO_LINES: string[];
declare const OUTRO_LINES: string[];
declare function roleOf(name: string): string;
declare function syllables(text: string): number;
declare function fill(template: string, rhyme: string, pick: (list: string[]) => string, bank: any): string;
declare function endWord(line: string): string;
declare function rhymeKey(word: string): string;
declare function schemeFor(lines: string[]): string;

import { Tool } from '../../../types';
import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import { PROSODY_PREAMBLE, CO_CREATION_PREAMBLE } from './songwriter-skills/helpers/preamble-builder';

export const lyricProsodyEvaluator = createDeclarativeCodeSkill({
  id: 'songwriting_lyric_prosody_evaluator',
  name: 'Advise Lyric & Structural Prosody Evaluator',
  description: 'Analyzes song lyrics for meter consistency, syllable deviation from a target, rhyme pairs, refrain detection, and recurring thematic vocabulary, separating section labels from sung lines, then returns concrete structural revision recommendations and a formatted report.',
  persistenceEnvVar: 'SONGWRITING_HOME',
  domainKnowledge: 'Lyric prosody metrics, syllable and stress patterning, rhyme evaluation, and structural songwriting craft',
  inputSchema: {
    type: 'object',
    properties: {
      draftId: SchemaProps.text({ title: 'Draft ID', description: 'Optional song draft identifier to attach to the evaluation', order: 1, hint: 'Links this evaluation to a specific draft in your lyric sketchbook' }),
      lyrics: SchemaProps.textarea({ title: 'Lyrics', description: 'Complete lyric text to evaluate', order: 2, hint: 'Paste the full lyric. Section labels like [Chorus] are detected and excluded from the metrics' }),
      genre: SchemaProps.text({ title: 'Genre', description: 'Musical genre used as context for structural expectations', order: 3, default: 'general', hint: 'e.g. pop, rock, hiphop, country, folk, edm, rnb' }),
      structure: SchemaProps.select(['verse-chorus', 'standard', 'aaba', 'simple', 'rap'], { title: 'Structure', description: 'Expected song structure', order: 4, default: 'verse-chorus', hint: 'The structural template the lyric is expected to follow' }),
      targetMeter: SchemaProps.number({ title: 'Target Meter', description: 'Target syllables per line for meter analysis', order: 5, minimum: 1, maximum: 20, default: 8, hint: 'Desired syllables per line; deviations are reported as meter consistency and standard deviation' }),
      referenceLyrics: SchemaProps.textarea({ title: 'Reference Lyrics', description: 'Optional reference lyric or style sample for comparison', order: 6, hint: 'Paste a reference lyric or style sample to compare against' }),
    },
    required: ['lyrics'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      success: { type: 'boolean', description: 'Whether the evaluation completed successfully' },
      data: { type: 'object', description: 'Prosody metrics, rhyme pairs, refrain lines, per-line metrics, theme signals, recommendations, and a formatted report' },
      present: {
        type: 'array',
        description: 'Pre-formatted, user-facing text blocks. This is how a skill controls its own layout without the renderer needing any knowledge of the skill.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Stable identifier for the block' },
            title: { type: 'string', description: 'Optional heading shown above the block' },
            kind: { type: 'string', description: "How to interpret the body. Defaults to 'text'." },
            body: { type: 'string', description: 'Pre-formatted plain text, rendered verbatim with line breaks preserved' },
          },
          required: ['id', 'body'],
        },
      },
      error: { type: 'string', description: 'Validation or execution error message' },
    },
    required: ['success', 'present'],
  },
  triggers: [
    { kind: 'user', phrase_examples: ['Check the prosody of these lyrics', 'Do these lines scan in iambic meter', 'Fix the stress pattern in this verse'] },
  ],
  isSkill: true,
  manifest: {},
  preamble: PROSODY_PREAMBLE,
  handler: async function handler(input: any, ctx: any) {
      const lyrics = String(input.lyrics || '').trim();
      const genre = String(input.genre || 'general').toLowerCase();
      const structure = String(input.structure || 'verse-chorus');
      const targetMeter = Number(input.targetMeter || 8);

      if (!lyrics) {
        return {
          success: false,
          error: 'Paste lyrics to evaluate them.',
          present: [{ id: 'message', title: 'Not completed', kind: 'text', body: 'Paste lyrics to evaluate them.' }],
        };
      }

      const rawLines = lyrics.split(/\r?\n/);
      const sectionMarkers: Array<{ label: string; beforeLine: number }> = [];
      const lyricLines: string[] = [];
      rawLines.forEach(function (line) {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (SECTION_LABEL.test(trimmed)) {
          sectionMarkers.push({ label: trimmed.replace(/^[\[(]|[:\])]?\s*$/g, '').trim() || trimmed, beforeLine: lyricLines.length + 1 });
          return;
        }
        lyricLines.push(trimmed);
      });

      if (!lyricLines.length) {
        return {
          success: false,
          error: 'Every line was a section label, so there is no lyric to evaluate.',
          present: [{ id: 'message', title: 'Not completed', kind: 'text', body: 'Every line was a section label, so there is no lyric to evaluate.' }],
        };
      }

      const lineMetrics = lyricLines.map(function (line, index) {
        const words = line.split(/\s+/).filter(Boolean);
        const syllables = words.reduce(function (sum, word) { return sum + estimateSyllables(word); }, 0);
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

      const rhymePairs = [];
      for (let i = 0; i < lineMetrics.length; i += 1) {
        for (let j = i + 1; j < lineMetrics.length; j += 1) {
          const a = lineMetrics[i];
          const b = lineMetrics[j];
          if (a.rhymeKey.length < 3 || a.rhymeKey !== b.rhymeKey) continue;
          if (SECTION_BOUNDARY.test(a.text) || a.text.toLowerCase() === b.text.toLowerCase()) continue;
          rhymePairs.push({ lines: [a.line, b.line], rhyme: a.rhymeKey, type: 'full' });
        }
      }

      const syllableCounts = lineMetrics.map(function (m) { return m.syllables; });
      const averageSyllables = syllableCounts.reduce(function (s, v) { return s + v; }, 0) / syllableCounts.length;
      const meterVariance = syllableCounts.reduce(function (s, v) { return s + Math.pow(v - targetMeter, 2); }, 0) / syllableCounts.length;
      const meterDeviation = Math.sqrt(meterVariance);
      const withinTarget = syllableCounts.filter(function (v) { return Math.abs(v - targetMeter) <= 2; }).length;
      const meterConsistency = Math.round((withinTarget / syllableCounts.length) * 1000) / 1000;

      const repeatedWords: Record<string, number> = {};
      lyricLines.forEach(function (line) {
        line.toLowerCase().replace(/[^a-z']/g, ' ').split(/\s+/).forEach(function (word) {
          if (word.length > 3) repeatedWords[word] = (repeatedWords[word] || 0) + 1;
        });
      });
      const themeWords = Object.keys(repeatedWords)
        .filter(function (w) { return repeatedWords[w] > 1; })
        .sort(function (a, b) { return repeatedWords[b] - repeatedWords[a]; })
        .slice(0, 8);

      const refrainLines: string[] = [];
      lyricLines.forEach(function (line) {
        if (SECTION_BOUNDARY.test(line) && refrainLines.indexOf(line) === -1) refrainLines.push(line);
      });

      const recommendations = [];
      if (meterConsistency < 0.5) {
        recommendations.push('Only ' + Math.round(meterConsistency * 100) + '% of lines sit within two syllables of the ' + targetMeter + '-syllable target. Vary line length deliberately or set a targetMeter that matches how you intend to sing it.');
      }
      if (rhymePairs.length === 0) {
        recommendations.push('No end rhymes were detected across ' + lyricLines.length + ' lyric lines. Add a deliberate rhyme scheme or use slant rhyme intentionally.');
      }
      if (themeWords.length === 0) {
        recommendations.push('No word repeats across the lyric, so there is no recurring vocabulary to hook into. Reinforce the central image.');
      }
      if (lyricLines.length < 4) {
        recommendations.push('Only ' + lyricLines.length + ' lyric line(s) supplied; at least four are needed before meter and rhyme say anything about the song.');
      }
      const longest = lineMetrics.reduce(function (a, b) { return b.syllables > a.syllables ? b : a; }, lineMetrics[0]);
      const shortest = lineMetrics.reduce(function (a, b) { return b.syllables < a.syllables ? b : a; }, lineMetrics[0]);
      if (longest.syllables - shortest.syllables > targetMeter) {
        recommendations.push('Line lengths range from ' + shortest.syllables + ' to ' + longest.syllables + ' syllables (line ' + longest.line + ' is the outlier). Even that spread is singable; more than a target-meter gap usually is not.');
      }
      if (recommendations.length === 0) {
        recommendations.push('Meter, rhyme signal and thematic vocabulary are all present and consistent enough to carry into a melodic pass.');
      }

      const evaluation = {
        id: 'song_eval_' + Date.now(),
        draftId: input.draftId || null,
        genre: genre,
        structure: structure,
        targetMeter: targetMeter,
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

      const reportLines = [];
      reportLines.push('Genre: ' + genre + '   Structure: ' + structure + '   Target meter: ' + targetMeter + ' syllables/line');
      reportLines.push('Lyric lines: ' + lyricLines.length + '   Section labels: ' + sectionMarkers.length);
      reportLines.push('Average syllables per line: ' + evaluation.averageSyllablesPerLine + '   Std deviation: ' + evaluation.meterDeviation);
      reportLines.push('Lines within 2 syllables of target: ' + Math.round(meterConsistency * 100) + '%');
      reportLines.push('');
      reportLines.push('LINE METRICS');
      lineMetrics.forEach(function (m) {
        reportLines.push('  ' + String(m.line).padStart(3) + '. ' + String(m.syllables).padStart(2) + ' syl  ' + m.text);
      });
      reportLines.push('');
      reportLines.push('RHYME (' + rhymePairs.length + ' pair(s))');
      if (rhymePairs.length === 0) {
        reportLines.push('  None detected.');
      } else {
        rhymePairs.forEach(function (p) { reportLines.push('  lines ' + p.lines[0] + ' & ' + p.lines[1] + ' -> -' + p.rhyme); });
      }
      if (refrainLines.length) {
        reportLines.push('');
        reportLines.push('HOOK / REFRAIN LINES');
        refrainLines.forEach(function (l) { reportLines.push('  ' + l); });
      }
      reportLines.push('');
      reportLines.push('RECURRING VOCABULARY');
      reportLines.push(themeWords.length ? '  ' + themeWords.join(', ') : '  None - no word repeats.');
      reportLines.push('');
      reportLines.push('RECOMMENDATIONS');
      recommendations.forEach(function (r, i) { reportLines.push('  ' + (i + 1) + '. ' + r); });

      const reportBody = reportLines.join('\n');

      const store = ctx.store.load('lyric-evaluations', []);
      store.push(evaluation);
      ctx.store.save('lyric-evaluations', store);

      return {
        success: true,
        data: { evaluation: evaluation, storePath: ctx.store.getFilePath('lyric-evaluations') },
        present: [{ id: 'report', title: 'Lyric & Prosody Report', kind: 'text', body: reportBody }],
      };
    },
});

export const musicalCoCreation = createDeclarativeCodeSkill({
  id: 'songwriting_musical_lyric_cocreation',
  name: 'Aid Musical & Lyric Co-Creation Engine',
  description: 'Generates a structured song draft with a key, meter, tempo feel and a real chord progression per section, rhyme-matched lyric lines drawn from theme vocabulary, a verbatim-repeating chorus hook, computed per-section rhyme schemes, a beat sheet, and a formatted plain-text song with chords over the lyrics.',
  persistenceEnvVar: 'SONGWRITING_HOME',
  domainKnowledge: 'Song craft co-creation, genre-aware chord progression, lyric section structure, hook design',
  inputSchema: {
    type: 'object',
    properties: {
      theme: SchemaProps.text({ title: 'Theme', description: 'Central emotional theme or subject of the song', order: 1, hint: 'e.g. love, loss, triumph, journey, rebellion, nostalgia' }),
      topic: SchemaProps.text({ title: 'Topic', description: 'Optional title or concrete subject used in the hook', order: 2, hint: 'Becomes the song title and grounds the verse detail' }),
      genre: SchemaProps.text({ title: 'Genre', description: 'Musical genre or style direction', order: 3, default: 'pop', hint: 'e.g. pop, rock, hiphop, country, folk, edm, rnb' }),
      mood: SchemaProps.text({ title: 'Mood', description: 'Emotional tone for the composition', order: 4, default: 'hopeful', hint: 'e.g. hopeful, melancholic, energetic, introspective' }),
      structure: SchemaProps.select(['verse-chorus', 'standard', 'aaba', 'simple', 'rap'], { title: 'Structure', description: 'Requested song structure', order: 5, default: 'verse-chorus', hint: 'Section ordering template for the generated draft' }),
      sectionCount: SchemaProps.number({ title: 'Section Count', description: 'Number of sections to generate, from 2 to 12', order: 6, minimum: 2, maximum: 12, hint: 'Controls how many sections the engine produces from the template' }),
      seed: SchemaProps.integer({ title: 'Seed', description: 'Optional deterministic seed for repeatable variations', order: 7, minimum: 0, hint: 'Enter a number for reproducible drafts across runs' }),
      existingContent: SchemaProps.textarea({ title: 'Existing Content', description: 'Optional existing lyric or brief to preserve while generating a revision', order: 8, hint: 'Paste existing material to build upon or revise' }),
      save: SchemaProps.boolean({ title: 'Save', description: 'Persist the generated draft in the songwriter workspace', order: 9, default: true, hint: 'Writes the draft to ASSISTANT_HOME/drafts.json when true' }),
    },
    required: ['theme'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      success: { type: 'boolean', description: 'Whether the song draft was generated successfully' },
      data: { type: 'object', description: 'Generated song draft with key, chords, sections, beat sheet, syllable profile, and formatted plain-text song' },
      error: { type: 'string', description: 'Validation or execution error message' },
    },
    required: ['success', 'present'],
  },
  triggers: [
    { kind: 'user', phrase_examples: ['Write a song about this theme', 'Generate chords and lyrics for this brief', 'Create a verse-chorus draft'] },
  ],
  isSkill: true,
  manifest: { lowerOrderTools: ['songwriting-lyric-co-creation'] },
  preamble: CO_CREATION_PREAMBLE,
  handler: async function handler(input: any, ctx: any) {
      const theme = String(input.theme || '').trim();
      const genre = String(input.genre || 'pop').toLowerCase();
      const mood = String(input.mood || 'hopeful').toLowerCase();
      const structure = String(input.structure || 'verse-chorus');
      const topic = String(input.topic || theme || 'Untitled song');
      const seed = Math.abs(parseInt(input.seed, 10) || 0);

      if (!theme) {
        return {
          success: false,
          error: 'A theme is required before a draft can be generated.',
          present: [{ id: 'message', title: 'Not completed', kind: 'text', body: 'A theme is required before a draft can be generated.' }],
        };
      }

      const bank = THEMES[theme.toLowerCase()] || THEMES.love;
      const music = GENRE_MUSIC[genre] || GENRE_MUSIC.pop;

      const templateNames = (STRUCTURES[structure] || STRUCTURES.standard).slice();
      const sectionCount = Math.max(2, Math.min(12, Number(input.sectionCount || 0) || templateNames.length));
      let sectionNames = templateNames.slice(0, sectionCount);
      while (sectionNames.length < sectionCount) {
        const verseNumber = sectionNames.filter(function (s) { return s.indexOf('verse') === 0; }).length + 1;
        sectionNames.splice(Math.max(1, sectionNames.length - 1), 0, 'verse ' + verseNumber);
      }

      let cursor = seed;
      function pick<T>(list: T[]): T {
        const value = list[cursor % list.length];
        cursor += 1;
        return value;
      }
      function rhymeWord(index: number) {
        const family = bank.rhyme[index % bank.rhyme.length];
        return family[cursor % family.length];
      }

      const chorusSetIndex = seed % CHORUS_SETS.length;
      const chorusRhymes = [rhymeWord(0), rhymeWord(1)];
      const chorusLines = [
        fill(CHORUS_SETS[chorusSetIndex][0], chorusRhymes[0], pick, bank),
        fill(CHORUS_SETS[chorusSetIndex][1], chorusRhymes[1], pick, bank),
      ];

      const verseCounter = { verse: 0, bridge: 0 };
      const usedLines: Record<string, boolean> = {};
      function uniqueLine(make: (attempt: number) => string) {
        for (let attempt = 0; attempt < 12; attempt += 1) {
          const line = make(attempt);
          if (!usedLines[line]) {
            usedLines[line] = true;
            return line;
          }
        }
        const fallback = make(12) + ' ' + (Object.keys(usedLines).length % 2 === 0 ? 'again' : 'still');
        usedLines[fallback] = true;
        return fallback;
      }

      function buildVerse() {
        verseCounter.verse += 1;
        const r = rhymeWord(verseCounter.verse);
        const lines = [
          uniqueLine(function (a) { return fill(VERSE_A[(verseCounter.verse - 1 + a) % VERSE_A.length], r, pick, bank); }),
          uniqueLine(function (a) { return fill(VERSE_B[(verseCounter.verse - 1 + a) % VERSE_B.length], r, pick, bank); }),
        ];
        if (music.linesPerSection >= 4) {
          const r2 = rhymeWord(verseCounter.verse + 2);
          lines.push(uniqueLine(function (a) { return fill(VERSE_A[(verseCounter.verse + a) % VERSE_A.length], r2, pick, bank); }));
          lines.push(uniqueLine(function (a) { return fill(VERSE_B[(verseCounter.verse + a) % VERSE_B.length], r2, pick, bank); }));
        }
        return lines;
      }

      interface Section {
        order: number;
        section: string;
        role: string;
        purpose: string;
        chordProgression: string[];
        lines: string[];
        rhymeScheme: string;
        endWords: string[];
        averageSyllablesPerLine: number;
        transition: string;
      }

      const sections: Section[] = sectionNames.map(function (name, index) {
        const role = roleOf(name);
        const progression: string[] = pick(music.progressions);
        let lines: string[];
        if (role === 'chorus') {
          lines = chorusLines.slice();
        } else if (role === 'bridge') {
          verseCounter.bridge += 1;
          const r = rhymeWord(verseCounter.bridge + 3);
          lines = [
            fill(BRIDGE_LINES[(verseCounter.bridge - 1) % BRIDGE_LINES.length], r, pick, bank),
            fill(BRIDGE_LINES[((verseCounter.bridge - 1) + 1) % BRIDGE_LINES.length], r, pick, bank),
          ];
        } else if (role === 'intro') {
          lines = [fill(INTRO_LINES[0], '', pick, bank), fill(INTRO_LINES[1], '', pick, bank)];
        } else if (role === 'outro') {
          lines = [fill(OUTRO_LINES[0], '', pick, bank), fill(OUTRO_LINES[1], '', pick, bank)];
        } else {
          lines = buildVerse();
        }

        return {
          order: index + 1,
          section: name,
          role: role,
          purpose: ROLE_PURPOSE[role],
          chordProgression: progression,
          lines: lines,
          rhymeScheme: schemeFor(lines),
          endWords: lines.map(endWord),
          averageSyllablesPerLine: Math.round((lines.reduce(function (s, l) { return s + syllables(l); }, 0) / lines.length) * 10) / 10,
          transition: index === 0
            ? 'Open cold on the first downbeat, no count-in.'
            : role === 'chorus'
              ? 'Lift the final bar and cut straight into the next section.'
              : 'Two-bar lift into the next section.',
        };
      });

      const fullText = sections.map(function (section) {
        const chordLine = section.chordProgression.map(function (c, i) { return (i === 0 ? '' : '        ') + c; }).join('  ');
        return '[' + section.section.toUpperCase() + ']   ' + chordLine + '\n' + section.lines.join('\n');
      }).join('\n\n');

      const beatSheet = sections.map(function (s) {
        return {
          order: s.order,
          section: s.section,
          role: s.role,
          musicalFocus: s.purpose,
          chordProgression: s.chordProgression.join(' - '),
          lineCount: s.lines.length,
          rhymeScheme: s.rhymeScheme,
        };
      });

      const chordVocabulary: string[] = [];
      sections.forEach(function (s) {
        s.chordProgression.forEach(function (c) { if (chordVocabulary.indexOf(c) === -1) chordVocabulary.push(c); });
      });

      const verseSections = sections.filter(function (s) { return s.role === 'verse'; });
      const distinctVerseLines: Record<string, boolean> = {};
      verseSections.forEach(function (s) { s.lines.forEach(function (l) { distinctVerseLines[l] = true; }); });
      const totalVerseLines = verseSections.reduce(function (sum, s) { return sum + s.lines.length; }, 0);

      const header = [
        'Theme: ' + theme + '  |  Genre: ' + genre + '  |  Mood: ' + mood + '  |  Structure: ' + structure,
        'Key: ' + music.key + '  |  Meter: ' + music.meter + '  |  Tempo feel: ' + music.tempo,
        'Chord vocabulary: ' + chordVocabulary.join(', '),
      ].join('\n');

      const formattedSong = header + '\n\n--- LYRICS & CHORDS ---\n\n' + fullText + '\n\n--- BEAT SHEET ---\n'
        + beatSheet.map(function (b) { return b.order + '. ' + b.section.toUpperCase() + ' [' + b.role + '] ' + b.chordProgression + ' - ' + b.musicalFocus; }).join('\n');

      const syllableProfile: Array<{ section: string; line: number; text: string; syllables: number }> = [];
      sections.forEach(function (s) {
        s.lines.forEach(function (l, i) {
          syllableProfile.push({ section: s.section, line: i + 1, text: l, syllables: syllables(l) });
        });
      });

      const draft = {
        id: 'song_' + Date.now(),
        format: 'song',
        title: topic,
        theme: theme,
        genre: genre,
        mood: mood,
        topic: topic,
        structure: structure,
        key: music.key,
        meter: music.meter,
        tempoFeel: music.tempo,
        sections: sections,
        sectionCount: sections.length,
        verseCount: verseSections.length,
        chorusCount: sections.filter(function (s) { return s.role === 'chorus'; }).length,
        totalVerseLines: totalVerseLines,
        distinctVerseLines: Object.keys(distinctVerseLines).length,
        verseLinesAreDistinct: Object.keys(distinctVerseLines).length >= totalVerseLines,
        lyrics: { sections: sections, fullText: fullText },
        beatSheet: beatSheet,
        chordVocabulary: chordVocabulary,
        syllableProfile: syllableProfile,
        revision: input.existingContent
          ? { basedOn: 'existingContent', changes: ['Kept the supplied direction as the topic and theme', 'Regenerated section-level chord progressions and rhyme-matched lyric lines'] }
          : null,
        source: 'local',
        createdAt: new Date().toISOString(),
      };

      const result: { success: boolean; data: { draft: any; storePath?: string }; present: any[] } = { success: true, data: { draft: draft }, present: [{ id: 'song', title: topic, kind: 'text', body: formattedSong }] };
      if (input.save !== false) {
        const store = ctx.store.load('drafts', []);
        store.push(draft);
        ctx.store.save('drafts', store);
        result.data.storePath = ctx.store.getFilePath('drafts');
      }

      return result;
    },
});
