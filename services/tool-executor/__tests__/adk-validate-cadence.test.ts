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

  it('finds the prose cadences in the shipped catalogue', () => {
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((finding) => finding.severity === 'warning')).toBe(true);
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

  const reports = validateCatalog(catalog);
  const cadenceFindings = reports.flatMap((report) =>
    report.findings.filter((finding) => finding.rule === 'unschedulable-cadence'),
  );
  const cronFindings = reports.flatMap((report) =>
    report.findings.filter((finding) => finding.rule === 'invalid-cron-expression'),
  );

  /**
   * The thirteen Skills whose cadence names no period a scheduler could honour
   * ("Periodic DR readiness check", "Pre-bet risk check"). Their declarations
   * stay shipped — an isSkill Skill cannot drop its only trigger — and they
   * stay inert at runtime. Pinned so the list only changes consciously: fixing
   * one means deleting a line here; adding one means adding one.
   */
  const PENDING_CADENCE_SKILLS = [
    'analyze-performance',
    'budget-tracking',
    'career-job-market-positioning-evaluator',
    'cto-disaster-recovery-planner',
    'cto-team-delivery-health-evaluator',
    'finance-modeling-analysis',
    'marketing-audience-insights',
    'marketing-seo',
    'reporting-data-ops',
    'restaurant-financial-forecast-evaluator',
    'risk-regulatory-advisory',
    'sports-bankroll-co-pilot',
    'sports-ingame-predictive-modeling-scheduled',
  ];

  it('leaves only the documented pending cadences as warnings', () => {
    const reported = cadenceFindings
      .map((finding) => finding.location)
      .map((location) => location.replace(/^.*skills\/|\.ts\.triggers$/g, ''))
      .sort();
    expect(reported).toEqual([...PENDING_CADENCE_SKILLS].sort());
    expect(cadenceFindings.every((finding) => finding.severity === 'warning')).toBe(true);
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