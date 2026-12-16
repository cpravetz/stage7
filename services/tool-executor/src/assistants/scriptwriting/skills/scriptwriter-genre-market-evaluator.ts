import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import { GENRE_MARKET_PREAMBLE } from './genre-market/preamble';

// Preamble-injected helpers (sandbox IIFE scope).
declare function resolveGenreConventions(genre: string, genreFocus: string): any;
declare function collectMarketFindings(results: Record<string, any>, genre: string, conventions: any, script: string): any[];
declare function scoreReadiness(findings: any[]): { readiness: number; readinessRating: string };
declare function buildMarketReport(lines: string[], params: Record<string, any>): void;

const GENRE_MARKET_CONFIG_SCHEMA = {
  type: 'object',
  properties: {
    marketDataSource: SchemaProps.select(['spotify', 'soundcharts', 'billboard', 'general', 'custom'], { title: 'Market Data Source', description: 'Intended market/audience trend data source', order: 1, hint: 'Recorded on the report. No external trend data is fetched by this skill; the report states this explicitly.' }),
    targetFormat: SchemaProps.select(['script', 'film', 'video', 'podcast', 'presentation'], { title: 'Target Format', description: 'Target script format for readiness evaluation', order: 2, default: 'script', hint: 'The format being evaluated against genre conventions' }),
  },
};

/**
 * User half of the genre/market evaluator split. It was schedule-triggered while
 * requiring a genre and evaluating a script or topic that only a person supplies,
 * so the cadence promised evaluation of material that had not been written yet.
 * This half is user-triggered; scriptwriting-market-report-scheduled produces the
 * recurring per-genre market report instead.
 */
export const SCRIPTWRITER_GENRE_MARKET_EVALUATOR_USER = createDeclarativeCodeSkill({
  id: 'scriptwriting-genre-market-evaluator-user',
  name: 'Scriptwriter Genre & Market Evaluator',
  description: 'Evaluates a script or topic against genre craft conventions by delegating to narrative-arc-pacing-evaluator and scene-beat-dialogue-copilot, scoring structural readiness, and reporting which dependencies answered. Reports not-connected or partial status when a dependency fails instead of silently returning a half-empty evaluation. Does not query external market or chart data and says so in its output.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: {
    type: 'object',
    properties: {
      genre: SchemaProps.text({ title: 'Genre', description: 'Genre or storytelling mode', order: 1, default: 'drama', hint: 'e.g. drama, thriller, horror, comedy, sci-fi, documentary' }),
      genreFocus: SchemaProps.text({ title: 'Genre Focus', description: 'Primary genre for the assessment focus', order: 2, hint: 'Defaults to genre when omitted' }),
      marketDataSource: SchemaProps.select(['spotify', 'soundcharts', 'billboard', 'general', 'custom'], { title: 'Market Data Source', description: 'Intended source for market/audience trend data', order: 3, default: 'general', hint: 'Recorded on the report; no external data is fetched' }),
      targetFormat: SchemaProps.select(['script', 'film', 'video', 'podcast', 'presentation'], { title: 'Target Format', description: 'Target script format for evaluation', order: 4, default: 'script', hint: 'The format being evaluated against genre conventions' }),
      topic: SchemaProps.text({ title: 'Topic', description: 'Central story topic or premise', order: 5, hint: 'Used to generate the outline for beat coverage' }),
      logline: SchemaProps.text({ title: 'Logline', description: 'One-sentence story summary', order: 6, hint: 'Sharpens the generated outline and is flagged when missing' }),
      script: SchemaProps.textarea({ title: 'Script', description: 'Complete script or scene text to evaluate', order: 7, hint: 'Required for structural findings; omit to get outline-only evaluation' }),
      audience: SchemaProps.text({ title: 'Audience', description: 'Intended audience or distribution platform', order: 8, hint: 'Passed through to the delegated evaluators' }),
      targetDuration: SchemaProps.number({ title: 'Target Runtime', description: 'Target runtime in minutes', order: 9, minimum: 1, hint: 'Converts to a page target for the structural evaluation' }),
      pageTarget: SchemaProps.number({ title: 'Page Target', description: 'Target page count', order: 10, minimum: 1, default: 110, hint: 'Used when no target runtime is given' }),
      scriptId: SchemaProps.text({ title: 'Script ID', description: 'Identifier of the script this evaluation belongs to', order: 11, default: 'default', hint: 'Shared with the delegated evaluators so the per-script characters/<scriptId> cast store is read and written consistently' }),
    },
    required: ['genre'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      success: { type: 'boolean', description: 'Whether the evaluation completed successfully' },
      status: { type: 'string', description: 'Execution status: live, partial, not-connected, or error' },
      data: { type: 'object', description: 'Genre conventions, structural readiness score, findings, delegation outcomes, and a formatted report' },
      delegatedTo: { type: 'array', items: { type: 'string' }, description: 'Lower-order tool IDs this skill delegates to' },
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
      error: { type: 'string', description: 'Error message if failed' },
    },
    required: ['success', 'status', 'present'],
  },
  triggers: [
    {
      kind: 'user',
      phrase_examples: [
        'Evaluate this script against genre conventions',
        'Is this story ready for the market?',
        'Score this outline for genre readiness',
      ],
    },
  ],
  domainKnowledge: 'Scriptwriting genre conventions, structural readiness analysis, audience alignment',
  isSkill: true,
  preamble: GENRE_MARKET_PREAMBLE,
  manifest: {
    configSchema: GENRE_MARKET_CONFIG_SCHEMA
  },
  handler: async function handler(input, ctx) {
      const genre = String(input.genre || input.genreFocus || 'drama').toLowerCase();
      // Shared per-script cast store id (OD-24 D2), passed through to the delegated
      // evaluators so they read and write the same characters/<scriptId> roster.
      const scriptId = String(input.scriptId || 'default').trim() || 'default';
      const marketDataSource = String(input.marketDataSource || input.trendDataSource || 'general').toLowerCase();
      const targetFormat = String(input.targetFormat || input.format || 'script');
      const genreFocus = String(input.genreFocus || genre).toLowerCase();
      const topic = String(input.topic || '').trim();
      const script = String(input.script || '');
      const delegatedTo = ['scriptwriting-narrative-arc-pacing-evaluator', 'scriptwriting-scene-beat-dialogue-copilot'];

      if (!topic && !script) {
        return {
          success: false,
          status: 'error',
          delegatedTo: delegatedTo,
          data: null,
          error: 'Nothing to evaluate: supply a script, a topic, or both.',
          present: [
            ctx.render.text('notice', 'Nothing to evaluate', 'Supply a script, a topic, or both. Structural findings need a script; a topic alone yields outline coverage only.'),
          ],
        };
      }

      // ---- Delegation ---------------------------------------------------------------
      // Each delegation records its own outcome. A refusal or failure is reported rather than
      // swallowed, because a silently missing dependency made this skill report a half-empty
      // evaluation as a full one.
      const delegations: any[] = [];
      const results: Record<string, any> = {};

      async function delegate(toolId: string, args: Record<string, unknown>): Promise<any> {
        const record = { toolId: toolId, connected: false, error: null };
        try {
          const result = await ctx.delegate(toolId, args);
          if (result && result.success) {
            record.connected = true;
            delegations.push(record);
            return result.data || null;
          }
          record.error = (result && (result.error || result.message)) || 'Delegated skill returned no result.';
          delegations.push(record);
          return null;
        } catch (error: any) {
          record.error = error && error.message ? error.message : String(error);
          delegations.push(record);
          return null;
        }
      }

      const pacingData = await delegate('scriptwriting-narrative-arc-pacing-evaluator', {
        script: script || '',
        format: targetFormat,
        genre: genre,
        audience: input.audience || 'general',
        targetDuration: input.targetDuration || 0,
        pageTarget: input.pageTarget || 110,
        scriptId: scriptId,
      });
      if (pacingData) results.narrativeArcPacing = pacingData;

      const copilotData = await delegate('scriptwriting-scene-beat-dialogue-copilot', {
        topic: topic || 'Untitled script',
        format: targetFormat,
        genre: genre,
        audience: input.audience || 'general',
        targetDuration: input.targetDuration || 5,
        logline: input.logline || '',
        save: false,
        scriptId: scriptId,
      });
      if (copilotData) results.sceneBeatDialogue = copilotData;

      const connected = delegations.filter(function (d: any) { return d.connected; }).map(function (d: any) { return d.toolId; });
      const failed = delegations.filter(function (d: any) { return !d.connected; });

      if (!connected.length) {
        return {
          success: false,
          status: 'not-connected',
          delegatedTo: delegatedTo,
          data: { delegations: delegations, unavailableTools: delegatedTo },
          error: 'Neither ' + delegatedTo.join(' nor ') + ' answered, so no genre evaluation could be produced.',
          present: [
            ctx.render.text(
              'not-connected',
              'Evaluation unavailable',
              'This Skill delegates its structural work to ' + delegatedTo.join(' and ') + '. Neither answered: ' +
                failed.map(function (d: any) { return d.toolId + ' - ' + d.error; }).join('; ') +
                '. No evaluation was produced.',
            ),
          ],
        };
      }

      // ---- Genre conventions (craft conventions, not measured market demand) ---
      const conventions = resolveGenreConventions(genre, genreFocus);

      // ---- Findings -----------------------------------------------------------------
      const findings = collectMarketFindings(results, genre, conventions, script);
      const scoredReadiness = scoreReadiness(findings);
      const readiness = scoredReadiness.readiness;
      const readinessRating = scoredReadiness.readinessRating;

      const status = failed.length === 0 ? 'live' : 'partial';

      const marketFit = {
        genre: genre,
        genreFocus: genreFocus,
        marketDataSource: marketDataSource,
        marketDataScope: 'unavailable',
        marketDataNote: 'No external market, chart or trend data is queried by this skill. "' + marketDataSource + '" is recorded as the intended source; the findings below are structural evaluation against ' + genre + ' craft conventions, not measured demand.',
        targetFormat: targetFormat,
        connectedTools: connected,
        unavailableTools: failed.map(function (d) { return d.toolId; }),
        evaluationCoverage: connected.length + '/' + delegatedTo.length,
        narrativeArcAvailable: Boolean(results.narrativeArcPacing),
        sceneBeatDialogueAvailable: Boolean(results.sceneBeatDialogue),
        genreConventions: conventions,
        structuralReadiness: readiness,
        structuralReadinessRating: readinessRating,
        structuralReadinessNote: 'Structural readiness is the share of structural checks passed. It is not a market score.',
        findings: findings,
        delegations: delegations,
        narrativeArcPacing: results.narrativeArcPacing || null,
        sceneBeatDialogue: results.sceneBeatDialogue || null,
        delegatedTo: delegatedTo,
        generatedAt: new Date().toISOString(),
      };

      const reportLines: string[] = [];
      buildMarketReport(reportLines, { genre: genre, genreFocus: genreFocus, targetFormat: targetFormat, marketFit: marketFit, connected: connected, failed: failed, conventions: conventions, findings: findings, readiness: readiness, readinessRating: readinessRating });

      // 'any' because `storePath` is attached after the store save below.
      const evaluation: any = {
        id: 'market_eval_' + Date.now(),
        status: status,
        marketFit: marketFit,
        createdAt: new Date().toISOString(),
      };

      const store = ctx.store.load('genre-market-evaluations', []);
      store.push(evaluation);
      ctx.store.save('genre-market-evaluations', store);
      evaluation.storePath = ctx.store.getFilePath('genre-market-evaluations');

      // The skill owns its report layout; 'present' is the generic block contract.
      return {
        success: true,
        status: status,
        delegatedTo: delegatedTo,
        data: { evaluation: evaluation, marketFit: marketFit },
        error: null,
        present: [
          ctx.render.text('report', 'Genre & Market Evaluation', reportLines),
        ],
      };
    }
  });
SCRIPTWRITER_GENRE_MARKET_EVALUATOR_USER.configSchema = GENRE_MARKET_CONFIG_SCHEMA;
