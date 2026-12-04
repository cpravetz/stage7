import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';

/**
 * Scheduled half of the genre/market evaluator split.
 *
 * Produces the recurring per-genre market report over the configured genres and
 * regions. It deliberately does not pretend to fetch external trend data: there
 * is no market data provider wired up, so the report says what it is based on
 * rather than implying chart data it does not have.
 */
const SCRIPTWRITING_MARKET_REPORT_SCHEDULED = createDeclarativeCodeSkill({
  id: 'scriptwriting-market-report-scheduled',
  name: 'Genre Market Report',
  description: 'Scheduled genre and region market report built from configured project records, with no external trend data.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: {
    type: 'object',
    properties: {
      runReason: SchemaProps.text({ description: 'Why this run was invoked (schedule, manual)' }),
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      success: { type: 'boolean', description: 'Whether the report was generated' },
      data: { type: 'object', description: 'Per-genre and per-region report built from stored project records' },
      error: { type: 'string', description: 'Why no report could be produced' },
    },
    required: ['success'],
  },
  configSchema: {
    type: 'object',
    properties: {
      genres: { type: 'array', items: { type: 'string' }, description: 'Genres this report covers' },
      regions: { type: 'array', items: { type: 'string' }, description: 'Regions this report covers' },
      cadence: { type: 'string', description: 'Cron expression or schedule id for this run' },
    },
    required: ['genres'],
    additionalProperties: false,
  },
  triggers: [
    { kind: 'schedule', cadence: 'monthly' },
  ],
  domainKnowledge: 'Scriptwriting genre conventions, structural readiness analysis, audience alignment',
  isSkill: true,
  handler: async function handler(input, ctx) {
    const genres = Array.isArray(ctx.config?.genres) ? (ctx.config!.genres as unknown[]).map(String) : [];
    const regions = Array.isArray(ctx.config?.regions) ? (ctx.config!.regions as unknown[]).map(String) : [];
    const cadence = typeof ctx.config?.cadence === 'string' ? ctx.config.cadence : null;
    const runReason = typeof input?.runReason === 'string' ? input.runReason : 'schedule';

    // The only evidence available is what the scriptwriting Skills have actually
    // stored — no external trend data is fetched, and the report must not imply
    // otherwise. This used to read the `projects` key, which has no producer
    // anywhere in the catalogue, so every report tallied an empty list (OD-24
    // D2). The reads below are all keys with real producers: scene outlines and
    // pacing evaluations carry the genre and audience a project row needs, and
    // the per-script cast rosters the Scene Copilot persists give the report the
    // character footprint of each script.
    const outlines: Array<Record<string, any>> = ctx.store.load('scene-beat-dialogue', []);
    const pacingEvaluations: Array<Record<string, unknown>> = ctx.store.load('narrative-arc-pacing', []);
    const genreEvaluations: Array<Record<string, unknown>> = ctx.store.load('genre-market-evaluations', []);

    // A "project" is a stored scene outline: the one record whose producer (the
    // Scene Copilot) stamps genre and audience on every save.
    const projects = outlines;

    const byGenre: Record<string, { projects: number; regions: Record<string, number> }> = {};
    for (const genre of genres) {
      const matching = projects.filter((p) => p && String(p.genre || '') === genre);
      const regionCounts: Record<string, number> = {};
      for (const project of matching) {
        const region = String(project.region || project.audience || 'unspecified');
        regionCounts[region] = (regionCounts[region] || 0) + 1;
      }
      // Restrict the region breakdown to configured regions so the report cannot
      // widen its own scope.
      const scoped: Record<string, number> = {};
      for (const region of regions.length ? regions : Object.keys(regionCounts)) {
        scoped[region] = regionCounts[region] || 0;
      }
      byGenre[genre] = { projects: matching.length, regions: scoped };
    }

    // Per-script cast sizes, read from the shared characters/<scriptId> stores the
    // Scene Copilot writes. Script ids come off the outlines themselves, so the
    // report only ever reads rosters a producer has named.
    const scriptIds = Array.from(new Set(projects
      .map((p) => String((p && p.scriptId) || '').trim())
      .filter(Boolean)));
    const castByScript: Record<string, number> = {};
    for (const scriptId of scriptIds) {
      const roster: unknown = ctx.store.load('characters/' + scriptId, []);
      castByScript[scriptId] = Array.isArray(roster) ? roster.length : 0;
    }

    const report = {
      id: `market_report_${Date.now()}`,
      runReason,
      cadence,
      genres,
      regions,
      byGenre,
      castByScript,
      projectsExamined: projects.length,
      evaluationsExamined: pacingEvaluations.length + genreEvaluations.length,
      externalDataFetched: false,
      method: 'local-project-tally',
      sources: ['scene-beat-dialogue', 'narrative-arc-pacing', 'genre-market-evaluations', 'characters/<scriptId>'],
      disclaimer:
        'Built from locally stored scriptwriting records only (scene outlines, evaluations, and per-script cast rosters). No external chart, streaming, or sales data was fetched, so this is a demand signal of prior work, not market size.',
      createdAt: new Date().toISOString(),
    };
    ctx.store.save('market-reports', report);

    const covered = genres.filter((g: string) => byGenre[g].projects > 0);
    const castTotal = scriptIds.reduce((sum, id) => sum + castByScript[id], 0);
    return {
      success: true,
      data: report,
      present: [
        ctx.render.text(
          'report',
          'Genre Market Report',
          `Covered ${covered.length}/${genres.length} configured genre(s) across ${regions.length || 'all'} region(s), from ${projects.length} stored scene outline(s) and ${report.evaluationsExamined} evaluation(s), with ${castTotal} cast member(s) across ${scriptIds.length} script(s). No external trend data was fetched.`,
        ),
      ],
    };
  },
});

export { SCRIPTWRITING_MARKET_REPORT_SCHEDULED };