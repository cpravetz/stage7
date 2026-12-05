
import { Tool, SchemaRecord } from '../../../types';
import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import { sportsResultSchema, SPORTS_WAGERING_SAFETY_BOUNDARY } from '../sports-contract';

const MATCHUP_ODDS_INPUT = {
  type: 'object',
  properties: {
    event: SchemaProps.text({ description: 'Event/game identifier' }),
    teamA: SchemaProps.text({ description: 'Team A name' }),
    teamB: SchemaProps.text({ description: 'Team B name' }),
    sport: SchemaProps.text({ description: 'Sport context', default: 'generic' }),
    oddsA: SchemaProps.number({ description: 'Decimal odds for Team A' }),
    oddsB: SchemaProps.number({ description: 'Decimal odds for Team B' }),
    drawOdds: SchemaProps.number({ description: 'Draw odds (if applicable)' }),
    stake: SchemaProps.number({ description: 'Sample stake for EV calculation', default: 0 }),
    lineMovement: SchemaProps.objectArray({
      type: 'object',
      properties: {
        time: SchemaProps.text({ description: 'Timestamp of movement' }),
        market: SchemaProps.text({ description: 'Market name' }),
        movement: SchemaProps.number({ description: 'Odds movement magnitude' }),
      },
    }, { description: 'Historical line movement data' }),
  },
  required: ['event', 'oddsA', 'oddsB'],
};

export const MATCHUP_ODDS_EXPLAINER = createDeclarativeCodeSkill({
  id: 'sports-matchup-odds-explainer',
  name: 'Matchup & Odds Explainer',
  description: 'Advises on market odds, line movements, and statistical match-ups with mandatory responsible-play framing. Insights are strictly entertainment and expected-value math. Includes responsible-gaming disclaimers on every output.',
  persistenceEnvVar: 'SPORTS_GROUP_B_HOME',
  inputSchema: MATCHUP_ODDS_INPUT,
  outputSchema: sportsResultSchema('Odds explanation result'),
  domainKnowledge: 'Sports odds analysis, implied probability, line movement, expected value',
  triggers: [
    // OD-28 D1: was an Event trigger on an external odds event id with no
    // producer anywhere in `services/`. Per v7 §0.14 — who can produce the
    // required input — the honest trigger is User: the odds to explain come
    // from the person pasting them (oddsA/oddsB are required inputs and the
    // fallback data source). The fetch capability and its config-supplied
    // `oddsEndpoint` remain unchanged.
    {
      kind: 'user',
      phrase_examples: [
        'Explain why the odds moved on this game',
        'What do these odds imply for Lakers vs Celtics? Odds are -150 / +130.',
        'Break down the implied probability of this matchup at 2.5 / 1.9',
      ],
    },
  ],
  isSkill: true,
  manifest: {
    configSchema: {
      type: 'object',
      properties: {
        oddsEndpoint: SchemaProps.url({ description: 'Odds provider base URL for this Skill' }),
        requestTimeoutMs: SchemaProps.number({ description: 'Request timeout in milliseconds', default: 10000 }),
        oddsProvider: SchemaProps.select(['oddsdata', 'pinnacle', 'both'], { description: 'Odds data provider', default: 'both' }),
      },
    }
  },
  handler: async function handler(input, ctx) {
      const eventId = input.event || input.gameId || '';
      const teamA = input.teamA || 'Team A';
      const teamB = input.teamB || 'Team B';
      const sport = input.sport || 'generic';

      const defaults = { analyses: [], lastUpdated: new Date().toISOString() };
      // Keep the shape used below; an `[]` fallback made `store.analyses` throw.
      const loaded = ctx.store.load('matchup-odds', defaults);
      const store = loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? { ...defaults, ...loaded } : defaults;

      const oddsApi = String(ctx.config?.oddsEndpoint || '');
      const requestTimeoutMs = Number(ctx.config?.requestTimeoutMs) || 10000;

      async function fetchSportsbookOdds(apiUrl: string, event: string) {
        if (!apiUrl) {
          return { ok: false, status: 'not-configured', data: null, error: 'No odds provider configured: set oddsEndpoint in this Skill\'s configuration' };
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
        try {
          const url = apiUrl + (apiUrl.endsWith('/') ? '' : '/') + 'events/' + encodeURIComponent(event) + '/odds';
          const res = await fetch(url, { signal: controller.signal });
          if (!res.ok) {
            return { ok: false, status: 'http-error', data: null, error: 'HTTP ' + res.status };
          }
          const data = (await res.json()) as Record<string, unknown>;
          clearTimeout(timer);
          return { ok: true, status: 'ok', data };
        } catch (err) {
          clearTimeout(timer);
          const message = (err as { message?: string })?.message || String(err);
          return { ok: false, status: 'network-error', data: null, error: message };
        }
      }

      const oddsResult = await fetchSportsbookOdds(oddsApi, eventId);

      let oddsA = Number(input.oddsA) || 1.0;
      let oddsB = Number(input.oddsB) || 1.0;
      let drawOdds = Number(input.drawOdds) || null;

      if (oddsResult.ok && oddsResult.data) {
        oddsA = Number(oddsResult.data.oddsA) || oddsA;
        oddsB = Number(oddsResult.data.oddsB) || oddsB;
        drawOdds = oddsResult.data.drawOdds ? Number(oddsResult.data.drawOdds) : drawOdds;
      }

      const stake = Number(input.stake) || 0;

      function impliedProbability(odds: number): number {
        if (odds <= 0) return 0;
        return 1 / odds;
      }

      function calculateEV(odds: number, winProb: number, stakeAmount: number): number {
        const payout = odds * stakeAmount;
        const ev = (winProb * payout) - stakeAmount;
        return ev;
      }

      const impliedProbA = impliedProbability(oddsA);
      const impliedProbB = impliedProbability(oddsB);
      const impliedProbDraw = drawOdds ? impliedProbability(drawOdds) : null;

      const totalImplied = impliedProbA + impliedProbB + (impliedProbDraw || 0);
      const vig = totalImplied > 1 ? (totalImplied - 1) * 100 : 0;
      const fairOddsA = oddsA / totalImplied;
      const fairOddsB = oddsB / totalImplied;
      const fairDrawOdds = drawOdds ? drawOdds / totalImplied : null;

      const evA = stake > 0 ? calculateEV(oddsA, impliedProbA, stake) : null;
      const evB = stake > 0 ? calculateEV(oddsB, impliedProbB, stake) : null;

      const lineMovement = Array.isArray(input.lineMovement) ? input.lineMovement : [];
      const marketVariance = lineMovement.length > 0
        ? lineMovement.reduce((sum: number, lm: any) => sum + (Math.abs(lm.movement) || 0), 0) / lineMovement.length
        : 0;

      const responsiblePlay = {
        entertainmentFraming: 'All odds analysis is provided for entertainment and educational purposes only.',
        expectedValueDisclaimer: 'Expected value calculations are estimates and do not guarantee outcomes.',
        responsibleGamingNote: 'Please gamble responsibly. Set limits, take breaks, and never wager more than you can afford to lose.',
        riskLevel: stake > 0 && (evA !== null ? Math.abs(evA) : 0) > stake * 0.5 ? 'moderate' : 'low',
      };

      const sourceLabel = oddsResult.ok ? 'odds-api' : 'algorithmic';

      const analysis = {
        id: 'mo_' + Buffer.from(eventId).toString('base64').slice(0, 12),
        eventId,
        matchup: { teamA, teamB, sport },
        odds: { oddsA, oddsB, drawOdds, vigPercent: vig.toFixed(2) },
        impliedProbabilities: { teamA: impliedProbA, teamB: impliedProbB, draw: impliedProbDraw, totalImplied },
        fairOdds: { teamA: fairOddsA, teamB: fairOddsB, draw: fairDrawOdds },
        expectedValue: { stake, evA, evB, marketVariance },
        lineMovement,
        matchupAssessment: {
          relativeStrength: impliedProbA > impliedProbB ? 'Team A favored' : impliedProbB > impliedProbA ? 'Team B favored' : 'Even matchup',
          margin: Math.abs(impliedProbA - impliedProbB).toFixed(4),
        },
        responsiblePlay,
        generatedAt: new Date().toISOString(),
        source: sourceLabel,
        connectivityStatus: oddsResult.status,
      };

      store.analyses.push(analysis);
      ctx.store.save('matchup-odds', store);

      // The analysis was computed and persisted but never returned, so the Skill
      // produced no output at all while appearing to succeed. Report the result,
      // and say plainly when the numbers came from the fallback rather than the
      // configured provider, so an operator is never misled about their source.
      const usedFallback = !oddsResult.ok;
      const summaryLines = [
        'Matchup odds: ' + teamA + ' vs ' + teamB,
        'Odds ' + oddsA + ' / ' + oddsB + (drawOdds ? ' / ' + drawOdds : '') + ' (vig ' + analysis.odds.vigPercent + '%)',
        'Implied probability: ' + impliedProbA.toFixed(4) + ' vs ' + impliedProbB.toFixed(4),
        analysis.matchupAssessment.relativeStrength + ' (margin ' + analysis.matchupAssessment.margin + ')',
      ];
      if (usedFallback) {
        summaryLines.push('Odds source: algorithmic fallback - no odds provider configured, so these are the supplied input odds.');
      } else {
        summaryLines.push('Odds source: ' + oddsApi);
      }
      summaryLines.push(responsiblePlay.entertainmentFraming, responsiblePlay.expectedValueDisclaimer, responsiblePlay.responsibleGamingNote);

      return {
        success: true,
        status: 'ok',
        data: { analysis: analysis, analyses: store.analyses },
        source: sourceLabel,
        connectivityStatus: oddsResult.status,
        error: null,
        present: [ctx.render.text('matchup-odds', 'Matchup & odds', summaryLines.join('\n'))],
      };
    }
  });
MATCHUP_ODDS_EXPLAINER.configSchema = {
      type: 'object',
      properties: {
        oddsProvider: SchemaProps.select(['oddsdata', 'pinnacle', 'both'], { description: 'Odds data provider', default: 'both' }),
      },
    };
