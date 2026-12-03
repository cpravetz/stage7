import { validateBlueprint } from '../src/adk/validate';
import { buildCatalog } from '../src/adk/bootstrap';
import { validateCatalog } from '../src/adk/catalog';
import { allBlueprintSkills, type AssistantBlueprint } from '../src/adk/types';
import { allWorkflows } from '../src/data/skills';
import { TriggerScheduler } from '../src/services/TriggerScheduler';
import { createInMemoryTriggerRecordStore } from '../src/services/TriggerRecordStore';

/**
 * The cadence rule and the scheduler must agree.
 *
 * A cadence is only a live schedule when it has exactly one reading. The
 * validator says so at authoring time and the scheduler refuses it at runtime —
 * if the two ever disagree, one of them is either running something the author
 * did not schedule or hiding a declaration the author thinks is live.
 */
describe('unschedulable-cadence validation', () => {
  const catalog = buildCatalog();
  const tools = catalog.order.flatMap((id) => {
    const blueprint = catalog.blueprints.get(id);
    return blueprint ? allBlueprintSkills(blueprint) : [];
  });

  const findings = validateCatalog(catalog).flatMap((report) =>
    report.findings.filter((finding) => finding.rule === 'unschedulable-cadence'),
  );

  it('finds no prose cadence in the shipped catalogue', () => {
    // OD-24 D3 converted the last thirteen unschedulable cadences to real cron
    // expressions. The catalogue now ships none; a new prose cadence lands here.
    expect(findings).toEqual([]);
  });

  it('tells the author what to write instead of just rejecting it', () => {
    for (const finding of findings) {
      expect(finding.message).toContain('Declare cron with an exact expression');
      expect(finding.message).toContain('does not say when it fires');
    }
  });

  it('agrees exactly with what the scheduler refuses to run', () => {
    const scheduler = new TriggerScheduler({
      getTools: () => tools,
      getWorkflows: () => allWorkflows,
      store: createInMemoryTriggerRecordStore(),
      execute: async () => {
        throw new Error('not used');
      },
    });
    const { issues } = scheduler.list();

    expect(issues.length).toBe(findings.length);
  });

  it('stays quiet about a cadence that is a real interval', () => {
    const original = catalog.blueprints.get(catalog.order[0]);
    expect(original).toBeDefined();

    const before = allBlueprintSkills(original!).filter((tool) =>
      tool.triggers?.some((candidate) => candidate.kind === 'schedule' && !candidate.cron),
    );
    expect(before.length).toBeGreaterThan(0);
    const skillId = before[0].id;

    // Loaded blueprints are frozen, so give the validator a mutable copy with the
    // prose cadence replaced by the one interval that needs no interpretation.
    const blueprint = JSON.parse(JSON.stringify(original)) as AssistantBlueprint;
    const skill = allBlueprintSkills(blueprint).find((tool) => tool.id === skillId)!;
    const trigger = skill.triggers!.find((candidate) => candidate.kind === 'schedule')!;
    trigger.cron = undefined;
    trigger.cadence = 'Every 15 minutes';

    const reported = validateBlueprint(blueprint).findings.filter(
      (finding) => finding.rule === 'unschedulable-cadence' && finding.location.includes(skillId),
    );
    expect(reported).toEqual([]);
  });
});

describe('schedule-trigger schedulability', () => {
  const catalog = buildCatalog();
  const tools = catalog.order.flatMap((id) => {
    const blueprint = catalog.blueprints.get(id);
    return blueprint ? allBlueprintSkills(blueprint) : [];
  });

  const reports = validateCatalog(catalog);
  const cadenceFindings = reports.flatMap((report) =>
    report.findings.filter((finding) => finding.rule === 'unschedulable-cadence'),
  );
  const cronFindings = reports.flatMap((report) =>
    report.findings.filter((finding) => finding.rule === 'invalid-cron-expression'),
  );

  /**
   * OD-24 D3: the thirteen Skills that used to carry unschedulable prose
   * cadences, now pinned to the cron each prose cadence was converted to. The
   * mapping records the intent each prose form implied:
   *
   * - "After job discovery completes" (career positioning) — the upload→analysis
   *   path is the event subscription; the schedule is daily re-positioning.
   * - "Periodic DR readiness check" — weekly, Monday mornings.
   * - "Periodic DORA/velocity monitoring" — daily.
   * - "periodic budget-vs-actual monitoring" — daily.
   * - "periodic model refresh from the configured data source" — every 4 hours.
   * - "periodic reporting" — daily.
   * - "periodic risk/regulatory monitoring" — daily.
   * - "Periodic campaign performance review" — daily.
   * - "Periodic SEO audit" — weekly, Monday mornings.
   * - "Ongoing audience segment monitoring" — hourly.
   * - "Periodic financial forecast review from the configured data source" — weekly, Monday mornings.
   * - "Pre-bet risk check" — hourly.
   * - "Every 5 minutes during configured windows" — every 5 minutes; the skill
   *   reads its own configured windows.
   */
  const CONVERTED_CADENCE_CRONS: Readonly<Record<string, string>> = {
    'analyze-performance': '0 6 * * *',
    'budget-tracking': '0 7 * * *',
    'career-job-market-positioning-evaluator': '0 6 * * *',
    'cto-disaster-recovery-planner': '0 7 * * 1',
    'cto-team-delivery-health-evaluator': '0 8 * * *',
    'finance-modeling-analysis': '0 */4 * * *',
    'marketing-audience-insights': '0 * * * *',
    'marketing-seo': '0 6 * * 1',
    'reporting-data-ops': '0 6 * * *',
    'restaurant-financial-forecast-evaluator': '0 8 * * 1',
    'risk-regulatory-advisory': '0 7 * * *',
    'sports-bankroll-co-pilot': '0 * * * *',
    'sports-ingame-predictive-modeling-scheduled': '*/5 * * * *',
  };

  it('leaves no cadence warnings: every converted skill now carries its pinned cron', () => {
    const reported = cadenceFindings.map((finding) => finding.location);
    expect(reported).toEqual([]);

    const mismatches: string[] = [];
    for (const [skillId, cron] of Object.entries(CONVERTED_CADENCE_CRONS)) {
      const skill = tools.find((tool) => tool.id === skillId);
      const schedule = skill?.triggers?.find((candidate) => candidate.kind === 'schedule');
      if (skill?.triggers?.find((candidate) => candidate.kind === 'schedule')?.cron !== cron) {
        mismatches.push(`${skillId}: expected cron "${cron}", found "${(schedule as { cron?: string } | undefined)?.cron ?? 'none'}"`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('ships no cron expression the parser cannot read', () => {
    expect(cronFindings).toEqual([]);
  });

  it('rejects a declared cron that does not parse as an error', () => {
    const original = catalog.blueprints.get(catalog.order[0]);
    expect(original).toBeDefined();

    const blueprint = JSON.parse(JSON.stringify(original)) as AssistantBlueprint;
    const skill = allBlueprintSkills(blueprint).find((tool) =>
      tool.triggers?.some((candidate) => candidate.kind === 'schedule'),
    )!;
    const trigger = skill.triggers!.find((candidate) => candidate.kind === 'schedule')!;
    trigger.cadence = undefined;
    trigger.cron = 'every tuesday maybe';

    const reported = validateBlueprint(blueprint).findings.filter(
      (finding) => finding.rule === 'invalid-cron-expression' && finding.location.includes(skill.id),
    );
    expect(reported).toHaveLength(1);
    expect(reported[0].severity).toBe('error');
    expect(reported[0].message).toContain('does not parse');
  });

  it('keeps a prose cadence a warning, not an error', () => {
    const original = catalog.blueprints.get(catalog.order[0]);
    expect(original).toBeDefined();

    const blueprint = JSON.parse(JSON.stringify(original)) as AssistantBlueprint;
    const skill = allBlueprintSkills(blueprint).find((tool) =>
      tool.triggers?.some((candidate) => candidate.kind === 'schedule'),
    )!;
    const trigger = skill.triggers!.find((candidate) => candidate.kind === 'schedule')!;
    trigger.cron = undefined;
    trigger.cadence = 'periodic whatever monitoring';

    const reported = validateBlueprint(blueprint).findings.filter(
      (finding) => finding.rule === 'unschedulable-cadence' && finding.location.includes(skill.id),
    );
    expect(reported).toHaveLength(1);
    expect(reported[0].severity).toBe('warning');
  });
});