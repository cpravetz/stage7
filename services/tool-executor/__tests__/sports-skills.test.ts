import { sportsSkills } from '../src/assistants/sports';
import { ToolExecutor } from '../src/services/ToolExecutor';
import { Tool } from '../src/types';

describe('sportsSkills', () => {
  // Eight after splitting the ingame predictor into an ad-hoc user half and a
  // scoped scheduled half (see docs/skill-class4-split-configs.md).
  it('exports exactly eight skills', () => {
    expect(sportsSkills).toHaveLength(8);
  });

  it('exports unique skill ids', () => {
    const ids = sportsSkills.map(s => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('has Performance Group — three skills', () => {
    const perfGroup = sportsSkills.filter(s =>
      ['sports-tactical-roster-evaluator', 'sports-battlecard-creator', 'sports-scouting-alert-dispatcher'].includes(s.id)
    );
    expect(perfGroup).toHaveLength(3);
  });

  // Five after the split: both predictor halves belong to the Wagering Group.
  it('has Wagering Group — five skills', () => {
    const wagerGroup = sportsSkills.filter(s =>
      ['sports-matchup-odds-explainer', 'sports-bankroll-co-pilot', 'sports-line-alert-dispatcher', 'sports-predictor-ad-hoc', 'sports-ingame-predictive-modeling-scheduled'].includes(s.id)
    );
    expect(wagerGroup).toHaveLength(5);
  });

  it('splits the ingame predictor into a user half and a scoped scheduled half', () => {
    const adHoc = sportsSkills.find(s => s.id === 'sports-predictor-ad-hoc')!;
    const scheduled = sportsSkills.find(s => s.id === 'sports-ingame-predictive-modeling-scheduled')!;

    expect(adHoc.triggers![0].kind).toBe('user');
    // It was isSkill: false before the split, which kept a working predictor
    // out of the user's Skill list entirely.
    expect(adHoc.isSkill).toBe(true);
    expect(scheduled.triggers![0].kind).toBe('schedule');

    // The scope guard the split exists for: at least one of the three selectors
    // must be set, so the scheduled half cannot range over every live game.
    const config = scheduled.configSchema as { anyOf?: Array<{ required: string[] }> };
    expect(config.anyOf).toBeDefined();
    const requiredAcross = config.anyOf!.flatMap((clause) => clause.required);
    expect(requiredAcross).toEqual(expect.arrayContaining(['matchIds', 'teams', 'sports']));

    const source = scheduled.manifest.sourceCode as string;
    expect(source).toContain('No scope configured');
  });

  describe('Performance Group skills', () => {
    it('Tactical Roster Evaluator is a code skill with real calculations', () => {
      const skill = sportsSkills.find(s => s.id === 'sports-tactical-roster-evaluator')!;
      expect(skill.type).toBe('code');
      expect(skill.manifest.language).toBe('javascript');
      expect(skill.inputSchema).toBeDefined();
      expect(skill.outputSchema).toBeDefined();
      expect(skill.triggers).toBeDefined();
      expect(skill.triggers!.length).toBeGreaterThan(0);
      const source = skill.manifest.sourceCode as string;
      expect(source).toContain('computeTacticalEvaluation');
      expect(source).toContain('synergyScores');
      expect(source).toContain('weaknessIndices');
      expect(source).toContain('SPORTS_GROUP_A_HOME');
    });

    it('Battlecard Creator has configSchema and not-connected behavior', () => {
      const skill = sportsSkills.find(s => s.id === 'sports-battlecard-creator')!;
      expect(skill.type).toBe('code');
      expect(skill.manifest.configSchema).toBeDefined();
      expect((skill.manifest.configSchema as any).properties!.dataProvider).toBeDefined();
      const source = skill.manifest.sourceCode as string;
      expect(source).toContain('dataConnected');
      expect(source).toContain('battlecard-archives');
      expect(source).toMatch(/SPORTS_GROUP_A_HOME|\/tmp\/sports\/group-a/);
      expect(source).not.toContain('SPORTS_GROUP_B_HOME');
    });

    it('Scouting Alert Dispatcher is dry-run and confirmation-gated', () => {
      const skill = sportsSkills.find(s => s.id === 'sports-scouting-alert-dispatcher')!;
      const source = skill.manifest.sourceCode as string;
      expect(source).toContain('dryRun');
      expect(source).toContain('confirmationRequired');
      expect(source).toMatch(/SPORTS_GROUP_A_HOME|\/tmp\/sports\/group-a/);
      expect(source).not.toContain('SPORTS_GROUP_B_HOME');
    });

    it('Performance skills use Group A persistence paths only', () => {
      const perfIds = ['sports-tactical-roster-evaluator', 'sports-battlecard-creator', 'sports-scouting-alert-dispatcher'];
      for (const skill of sportsSkills.filter(s => perfIds.includes(s.id))) {
        const source = skill.manifest.sourceCode as string;
        expect(source).toMatch(/SPORTS_GROUP_A_HOME|\/tmp\/sports\/group-a/);
        expect(source).not.toContain('SPORTS_GROUP_B_HOME');
        expect(source).not.toContain('/tmp/sports/group-b');
      }
    });
  });

  describe('Wagering Group skills', () => {
    it('Matchup & Odds Explainer has real EV math and responsible-play language', () => {
      const skill = sportsSkills.find(s => s.id === 'sports-matchup-odds-explainer')!;
      expect(skill.type).toBe('code');
      const source = skill.manifest.sourceCode as string;
      expect(source).toContain('impliedProbability');
      expect(source).toContain('calculateEV');
      expect(source).toContain('responsiblePlay');
      expect(source).toContain('entertainment');
      expect(source).toContain('responsible');
      expect(source).not.toContain('placeWager');
      expect(source).not.toContain('place_bet');
    });

    it('Bankroll Co-Pilot enforces responsible-play limits with real calculations', () => {
      const skill = sportsSkills.find(s => s.id === 'sports-bankroll-co-pilot')!;
      const source = skill.manifest.sourceCode as string;
      expect(source).toContain('kellyFraction');
      expect(source).toContain('violations');
      expect(source).toContain('blocked');
      expect(source).toContain('unitLimit');
      expect(source).toContain('single-bet-cap');
      expect(source).toContain('responsiblePlay');
      expect(source).toContain('SPORTS_GROUP_B_HOME');
      expect(source).not.toContain('SPORTS_GROUP_A_HOME');
      expect(source).not.toContain('/tmp/sports/group-a');
      // Contains sportsbook reference only in disclaimer about NOT using them
      const sportsbookMatches = source.match(/sportsbook/gi);
      expect(sportsbookMatches).toBeTruthy();
      expect(source).toContain('does not place bets');
    });

    it('Line-Alert Dispatcher never places wagers or accesses sportsbook accounts', () => {
      const skill = sportsSkills.find(s => s.id === 'sports-line-alert-dispatcher')!;
      const source = skill.manifest.sourceCode as string;
      expect(source).toContain('neverPlaceWagers');
      expect(source).toContain('neverAccessSportsbookAccounts');
      expect(source).toContain('dryRun');
      expect(source).toContain('confirmationRequired');
      expect(skill.manifest.configSchema).toBeDefined();
      expect(source).not.toContain('placeWager');
      expect(source).not.toContain('place_bet');
    });

    it('Wagering skills use Group B persistence paths and NOT Group A', () => {
      const wagerIds = ['sports-matchup-odds-explainer', 'sports-bankroll-co-pilot', 'sports-line-alert-dispatcher', 'sports-predictor-ad-hoc', 'sports-ingame-predictive-modeling-scheduled'];
      for (const skill of sportsSkills.filter(s => wagerIds.includes(s.id))) {
        const source = skill.manifest.sourceCode as string;
        expect(source).toMatch(/SPORTS_GROUP_B_HOME|\/tmp\/sports\/group-b/);
        expect(source).not.toContain('SPORTS_GROUP_A_HOME');
        expect(source).not.toContain('/tmp/sports/group-a');
      }
    });
  });

  describe('All skills must have required metadata', () => {
    for (const skill of sportsSkills) {
      it(`${skill.id} has triggers, inputSchema, outputSchema`, () => {
        expect(skill.triggers).toBeDefined();
        expect(skill.triggers!.length).toBeGreaterThan(0);
        expect(skill.inputSchema).toBeDefined();
        expect(skill.inputSchema!.properties).toBeDefined();
        expect(skill.outputSchema).toBeDefined();
        expect(skill.id).toBeTruthy();
        expect(skill.name).toBeTruthy();
        expect(skill.description).toBeTruthy();
        expect(skill.createdAt).toBeInstanceOf(Date);
        expect(skill.updatedAt).toBeInstanceOf(Date);
      });
    }
  });

  describe('Group isolation', () => {
    it('Performance group tools reference only Group A env/data paths', () => {
      const perf = sportsSkills.filter(s =>
        ['sports-tactical-roster-evaluator', 'sports-battlecard-creator', 'sports-scouting-alert-dispatcher'].includes(s.id)
      );
      for (const s of perf) {
        const src = (s.manifest.sourceCode || '') as string;
        expect(src).not.toContain('SPORTS_GROUP_B_HOME');
        expect(src).not.toContain('/tmp/sports/group-b');
      }
    });

    it('Wagering group tools reference only Group B env/data paths', () => {
      const wager = sportsSkills.filter(s =>
        ['sports-matchup-odds-explainer', 'sports-bankroll-co-pilot', 'sports-line-alert-dispatcher', 'sports-predictor-ad-hoc', 'sports-ingame-predictive-modeling-scheduled'].includes(s.id)
      );
      for (const s of wager) {
        const src = (s.manifest.sourceCode || '') as string;
        expect(src).not.toContain('SPORTS_GROUP_A_HOME');
        expect(src).not.toContain('/tmp/sports/group-a');
      }
    });
  });
});

describe('Handler returns its rendered result', () => {
  // A handler that builds and persists its record but forgets to return leaves
  // the caller with undefined while the store shows a saved artifact. Two
  // sports Skills shipped that way (battlecard-creator had the same defect and
  // was fixed in place); these tests invoke the real handlers through the
  // executor and pin the sibling contract: the persisted record comes back
  // with a present block rendering it.
  const runSkill = async (id: string, input: Record<string, unknown>) => {
    const skill = sportsSkills.find(s => s.id === id)!;
    const executor = new ToolExecutor(new Map([[skill.id, skill]]));
    const out = await executor.execute(skill, input);
    // ExecutionResult.output.output holds the handler's serialized JSON.
    const raw = (out as { output?: { output?: string } }).output?.output;
    if (typeof raw !== 'string') return raw;
    try {
      return JSON.parse(raw);
    } catch {
      // A handler that returns nothing surfaces here as an executor error
      // envelope rather than JSON; report it so the assertion failure names it.
      return { success: false, raw };
    }
  };

  it('Line-Alert Dispatcher returns the dispatched alert and a present block', async () => {
    const result = await runSkill('sports-line-alert-dispatcher', {
      entity: 'Lakers moneyline',
      sport: 'NBA',
      movementThreshold: 0.2,
      // Represent-tier gate: dry-run passes the confirmation check and matches
      // the Skill's own default (nothing is ever sent live).
      dryRun: true,
    });
    expect(result.success).toBe(true);
    expect(result.data.alert.entity).toBe('Lakers moneyline');
    expect(result.data.alert.id).toMatch(/^la_/);
    expect(result.data.alert.neverPlaceWagers).toBe(true);
    // The store persists across runs, so the array may already hold earlier
    // alerts; what matters is the returned record landing as its newest entry.
    expect(result.data.alerts.at(-1).id).toBe(result.data.alert.id);
    expect(result.present[0].body).toContain('Line alert dispatched');
  });

  it('Tactical Roster Evaluator returns the evaluation and a present block', async () => {
    const result = await runSkill('sports-tactical-roster-evaluator', {
      entity: 'Lakers',
      opponent: 'Celtics',
      playerMetrics: { points: 110, efficiency: 1.2 },
      opponentMetrics: { points: 104, efficiency: 0.9 },
    });
    expect(result.success).toBe(true);
    expect(result.data.evaluation.entity).toBe('Lakers');
    expect(result.data.evaluation.id).toMatch(/^tre_/);
    expect(result.data.evaluations.at(-1).id).toBe(result.data.evaluation.id);
    expect(result.present[0].body).toBeTruthy();
  });
});
