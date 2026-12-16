/**
 * Pure helpers for scriptwriter-genre-market-evaluator: the craft conventions
 * table, the findings builder (structural checks from delegated results) and
 * the report renderer. Serialized into the sandbox preamble (see preamble.ts).
 */

export const GENRE_CONVENTIONS: Record<string, any> = {
  drama:     { pages: [95, 120],  minScenes: 8,  act1Share: [0.25, 0.32], act3Share: [0.18, 0.28], requires: ['incitingIncident', 'midpoint', 'climax'], note: 'Character-credible escalation; ambiguity over spectacle.' },
  thriller:  { pages: [95, 115],  minScenes: 10, act1Share: [0.20, 0.28], act3Share: [0.22, 0.32], requires: ['incitingIncident', 'midpoint', 'climax'], note: 'Clock pressure that tightens monotonically; a ticking-timer spine.' },
  horror:    { pages: [85, 110],  minScenes: 9,  act1Share: [0.20, 0.28], act3Share: [0.22, 0.32], requires: ['incitingIncident', 'climax'], note: 'Escalating threat and withheld information.' },
  comedy:    { pages: [85, 110],  minScenes: 10, act1Share: [0.22, 0.30], act3Share: [0.22, 0.32], requires: ['incitingIncident', 'midpoint', 'climax'], note: 'Escalating comic complications with a clean turn at the midpoint.' },
  'sci-fi':  { pages: [100, 125], minScenes: 10, act1Share: [0.22, 0.30], act3Share: [0.20, 0.30], requires: ['incitingIncident', 'midpoint', 'climax'], note: 'One high-concept question answered by the third act.' },
  documentary: { pages: [60, 100], minScenes: 5, act1Share: [0.20, 0.32], act3Share: [0.18, 0.30], requires: ['incitingIncident', 'resolution'], note: 'Access, structure and a clear subject turn.' },
};

export function resolveGenreConventions(genre: string, genreFocus: string): any {
  return GENRE_CONVENTIONS[genre] || GENRE_CONVENTIONS[genreFocus] || GENRE_CONVENTIONS.drama;
}

/** Structural findings from the pacing evaluation (length, scenes, acts, flags). */
export function pacingFindings(
  scenePacing: any,
  genre: string,
  conventions: any,
  script: string,
): any[] {
  const findings: any[] = [];
  if (scenePacing && scenePacing.pacing) {
    const p = scenePacing.pacing;
    if (p.totalPages < conventions.pages[0]) {
      findings.push({ severity: 'warn', code: 'below-genre-length', message: 'Script is ' + p.totalPages + ' pages; ' + genre + ' convention is ' + conventions.pages[0] + '-' + conventions.pages[1] + '. It reads as a short or a single act.' });
    } else if (p.totalPages > conventions.pages[1]) {
      findings.push({ severity: 'warn', code: 'above-genre-length', message: 'Script is ' + p.totalPages + ' pages; ' + genre + ' convention is ' + conventions.pages[0] + '-' + conventions.pages[1] + '. Trim or restructure before submission.' });
    } else {
      findings.push({ severity: 'ok', code: 'length-fit', message: 'Length of ' + p.totalPages + ' pages sits inside the ' + genre + ' convention of ' + conventions.pages[0] + '-' + conventions.pages[1] + '.' });
    }

    if (p.totalScenes < conventions.minScenes) {
      findings.push({ severity: 'warn', code: 'too-few-scenes', message: 'Only ' + p.totalScenes + ' scenes; ' + genre + ' features typically carry at least ' + conventions.minScenes + ' to sustain pace.' });
    }

    if (Array.isArray(p.actBreakdown) && p.actBreakdown.length === 3) {
      const act1 = p.actBreakdown[0].pageShare;
      const act3 = p.actBreakdown[2].pageShare;
      if (act1 > conventions.act1Share[1]) {
        findings.push({ severity: 'warn', code: 'front-loaded', message: 'Act 1 runs ' + act1 + '% of the script against a ' + genre + ' target of ' + conventions.act1Share[0] + '-' + conventions.act1Share[1] + '%. The middle will feel thin.' });
      }
      if (act3 < conventions.act3Share[0]) {
        findings.push({ severity: 'warn', code: 'rushed-ending', message: 'Act 3 runs ' + act3 + '% of the script against a ' + genre + ' target of ' + conventions.act3Share[0] + '-' + conventions.act3Share[1] + '%. The resolution is compressed.' });
      }
    }

    if (scenePacing.pacingFlags && scenePacing.pacingFlags.length) {
      const warns = scenePacing.pacingFlags.filter(function (f: any) { return f.severity === 'warn'; }).length;
      findings.push({
        severity: warns ? 'warn' : 'info',
        code: 'pacing-flags',
        message: scenePacing.pacingFlags.length + ' pacing flag(s) raised on the script, ' + warns + ' of them warnings. See the narrative arc report for the per-scene detail.',
      });
    }
  } else if (!script) {
    findings.push({ severity: 'info', code: 'no-script', message: 'No script was supplied, so structural findings were skipped. Only topic and outline signals are available.' });
  }
  return findings;
}

/** Structural findings from the scene-beat outline (beats, logline). */
export function outlineFindings(sceneOutline: any, genre: string, conventions: any): any[] {
  const findings: any[] = [];
  if (!sceneOutline) return findings;
  const beats = Array.isArray(sceneOutline.scenes) ? sceneOutline.scenes.map(function (s: any) { return s.storyBeat; }) : [];
  conventions.requires.forEach(function (beat: string) {
    if (beats.indexOf(beat) === -1) {
      findings.push({ severity: 'warn', code: 'missing-beat', message: 'The generated outline does not place a ' + beat + '. ' + genre + ' features are expected to carry it.' });
    }
  });
  findings.push({ severity: 'ok', code: 'outline-coverage', message: 'Outline covers ' + beats.length + ' distinct story beat(s): ' + (beats.join(', ') || 'none') + '.' });
  if (sceneOutline.logline) {
    findings.push({ severity: 'ok', code: 'logline-present', message: 'A logline was supplied, so the outline has a single through-line to sell.' });
  } else {
    findings.push({ severity: 'info', code: 'no-logline', message: 'No logline was supplied. A one-sentence logline is the first thing a buyer or reader screens on.' });
  }
  return findings;
}

export function collectMarketFindings(
  results: Record<string, any>,
  genre: string,
  conventions: any,
  script: string,
): any[] {
  const findings: any[] = [];
  findings.push(...pacingFindings(results.narrativeArcPacing, genre, conventions, script));
  findings.push(...outlineFindings(results.sceneBeatDialogue, genre, conventions));
  findings.push({ severity: 'info', code: 'genre-note', message: genre + ' convention applied: ' + conventions.note });
  return findings;
}

export function scoreReadiness(findings: any[]): { readiness: number; readinessRating: string } {
  const weights: Record<string, number> = { ok: 1, info: 0.5, warn: 0 };
  const scored = findings.filter(function (f: any) { return f.code !== 'genre-note'; });
  const readiness = scored.length
    ? Math.round((scored.reduce(function (sum: number, f: any) { return sum + weights[f.severity]; }, 0) / scored.length) * 100)
    : 0;
  const readinessRating = readiness >= 80 ? 'ready-to-submit' : readiness >= 55 ? 'needs-revision' : 'not-ready';
  return { readiness, readinessRating };
}

export function buildMarketReport(lines: string[], params: {
  genre: string;
  genreFocus: string;
  targetFormat: string;
  marketFit: any;
  connected: string[];
  failed: any[];
  conventions: any;
  findings: any[];
  readiness: number;
  readinessRating: string;
}): void {
  const { genre, genreFocus, targetFormat, marketFit, connected, failed, conventions, findings, readiness, readinessRating } = params;
  lines.push('Genre: ' + genre + (genreFocus !== genre ? '  (focus: ' + genreFocus + ')' : ''));
  lines.push('Target format: ' + targetFormat);
  lines.push('Evaluation coverage: ' + marketFit.evaluationCoverage + ' (' + connected.join(', ') + ')');
  if (failed.length) {
    lines.push('Unavailable: ' + failed.map(function (d: any) { return d.toolId + ' - ' + d.error; }).join('; '));
  }
  lines.push('');
  lines.push('DATA SCOPE');
  lines.push('  ' + marketFit.marketDataNote);
  lines.push('');
  lines.push('GENRE CONVENTION');
  lines.push('  Pages: ' + conventions.pages.join('-') + '   Minimum scenes: ' + conventions.minScenes);
  lines.push('  Act 1 share: ' + Math.round(conventions.act1Share[0] * 100) + '-' + Math.round(conventions.act1Share[1] * 100) + '%   Act 3 share: ' + Math.round(conventions.act3Share[0] * 100) + '-' + Math.round(conventions.act3Share[1] * 100) + '%');
  lines.push('  Required beats: ' + conventions.requires.join(', '));
  lines.push('  ' + conventions.note);
  lines.push('');
  lines.push('FINDINGS (' + findings.length + ')');
  findings.forEach(function (f: any) { lines.push('  [' + f.severity.toUpperCase() + '] ' + f.message); });
  lines.push('');
  lines.push('STRUCTURAL READINESS: ' + readiness + '% (' + readinessRating + ')');
  lines.push('  ' + marketFit.structuralReadinessNote);
}
