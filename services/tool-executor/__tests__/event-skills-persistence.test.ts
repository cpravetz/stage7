/**
 * Audit 1 Fix C: event-triggered runs persist their arriving data in each
 * Skill's own durable records, not just in the run's return value.
 *
 * Reference repro (PR #207): the career Advisor received the uploaded resume
 * via the upstream envelope but held it in a bare `{ resumeText }` stand-in
 * and never called `ctx.store.save`, so downstream discovery saw nothing.
 * The same drop shape existed across the portfolio: handlers that read only
 * flat `input.*` fields and never unwrap `input.upstreamData`, and computed
 * results that were returned and dropped. These tests drive the real skills
 * through the real ToolExecutor (child processes, file-backed store under
 * ASSISTANT_HOME), with declarative stubs for the lower-order tools they
 * delegate to, like advisor-upstream-resume.test.ts and content-skills.test.ts.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } from '../src/data/skills/code-skill-factory';
import { ToolExecutor } from '../src/services/ToolExecutor';
import { Tool } from '../src/types';

import { APPOINTMENT_PATIENT_INTAKE_DISPATCHER } from '../src/assistants/healthcare/skills/healthcare-appointment-patient-intake-dispatcher';
import { healthcareClinicalDecisionSupportEvaluator } from '../src/assistants/healthcare/skills/healthcare-clinical-decision-support-evaluator';
import { healthcareClinicalPracticeWorkflowEvaluator } from '../src/assistants/healthcare/skills/healthcare-clinical-practice-workflow-evaluator';
import { healthcarePatientCarePlanEducationalBriefingCopilot } from '../src/assistants/healthcare/skills/healthcare-patient-care-plan-educational-briefing-copilot';
import { CTO_ENGINEERING_ACTION_IAC_DRIFT_REMEDIATION } from '../src/assistants/cto/skills/cto-engineering-action-iac-drift-remediation';
import { EDITORIAL_CALENDAR_ARTICLE_COPILOT } from '../src/assistants/content/skills/editorial-calendar-article-copilot';
import { GOVERNED_PUBLISHING_CMS_DISPATCHER } from '../src/assistants/content/skills/governed-publishing-cms-dispatcher';
import { ROOM_STATUS_MANAGER_SKILL } from '../src/assistants/hotel/skills/hotel-room-status-manager';
import { HOUSEKEEPING_MANAGER_SKILL } from '../src/assistants/hotel/skills/hotel-housekeeping-manager';
import { INVENTORY_MANAGER_SKILL } from '../src/assistants/hotel/skills/hotel-inventory-manager';
import { MAINTENANCE_DISPATCHER_SKILL } from '../src/assistants/hotel/skills/hotel-maintenance-dispatcher';
import { RESTAURANT_RESERVATIONS_GUEST_PROFILE_MANAGER } from '../src/assistants/restaurant/skills/restaurant-reservations-guest-profile-manager';
import { RESTAURANT_SUPPLY_CHAIN_INVENTORY_REORDER_MANAGER } from '../src/assistants/restaurant/skills/restaurant-supply-chain-inventory-reorder-manager';
import { ANALYTICS_SCHEDULED_TREND_MONITOR } from '../src/assistants/analytics/skills/analytics-scheduled-trend-monitor';
import { ANALYTICS_ADHOC_QUERY_EVALUATOR } from '../src/assistants/analytics/skills/analytics-adhoc-query-evaluator';
import { PRODUCT_INSIGHTS_SCHEDULED } from '../src/assistants/product/skills/product-insights-scheduled';
import { MARKETING_REPORTS_SCHEDULED } from '../src/assistants/marketing/skills/marketing-reports-scheduled';

/** The executor envelope the dispatcher hands an event-triggered run: the emitting run's result, serialized. */
function envelope(data: Record<string, unknown>): { output: string } {
  return { output: JSON.stringify({ success: true, data }) };
}

interface SkillResult {
  success?: boolean;
  status?: string;
  error?: string | null;
  data?: Record<string, unknown> | null;
}

/** Run a real skill through a real executor with a file-backed ASSISTANT_HOME store. */
async function run(
  tool: Tool,
  input: Record<string, unknown>,
  home: string,
  registryTools: Tool[] = [],
  config?: Record<string, unknown>,
): Promise<SkillResult> {
  const registry = new Map<string, Tool>();
  for (const t of registryTools) registry.set(t.id, t);
  registry.set(tool.id, tool);

  if (config) (tool as Tool & { externalConfig?: Record<string, unknown> }).externalConfig = config;

  const executor = new ToolExecutor(registry);
  const exec = await executor.execute(tool, input);
  const output = exec.output as { output?: string } | undefined;
  if (typeof output?.output !== 'string') throw new Error(`Skill ${tool.id} produced no parseable envelope: ${JSON.stringify(exec).slice(0, 500)}`);
  const parsedResult = JSON.parse(output.output) as SkillResult;
  return parsedResult;
}

/** A stand-in lower-order tool that always fails with a not-connected message. */
function failingStub(id: string, error: string): Tool {
  return createDeclarativeCodeSkill({
    id,
    name: id + ' (stub)',
    description: 'Test stub: always fails',
    inputSchema: createSchemaRecord({}),
    outputSchema: createSchemaRecord({ success: SchemaProps.boolean() }),
    handler: async function handler() {
      return { success: false, error };
    },
  }) as Tool;
}

function readStore<T = unknown[]>(home: string, key: string): T {
  const file = path.join(home, `${key}.json`);
  expect(fs.existsSync(file)).toBe(true);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

describe('Audit 1 Fix C: event-triggered skills persist their arriving data', () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'event-skills-persistence-'));
    process.env.ASSISTANT_HOME = home;
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('the intake dispatcher stages the referral PHI under healthcare-pending-intakes', async () => {
    const result = await run(
      APPOINTMENT_PATIENT_INTAKE_DISPATCHER as Tool,
      {
        dryRun: true, // confirmation-gated: the executor refuses un-gated runs
        upstreamData: envelope({
          appointmentType: 'New patient consultation',
          reasonForVisit: 'Persistent cough',
          symptoms: ['fever', 'cough'],
          patient: { id: 'pat-7' },
        }),
      },
      home,
    );

    // The old failure surfaced here as not-connected with nothing stored.
    expect(result.status).toBe('not-connected'); // no endpoint configured; staging is the contract
    const intakes = readStore<Array<Record<string, unknown>>>(home, 'healthcare-pending-intakes');
    expect(intakes).toHaveLength(1);
    const payload = intakes[0].payload as Record<string, unknown>;
    expect(payload.appointmentType).toBe('New patient consultation');
    expect(payload.patientId).toBe('pat-7');
    expect(intakes[0].source).toBe('event');
  });

  it('the editorial copilot derives topics from the evaluator envelope and saves the calendar', async () => {
    const stubDrafting = createDeclarativeCodeSkill({
      id: 'content-drafting-adaptation',
      name: 'Content Drafting (stub)',
      description: 'Test stub: returns a brief for whatever topic it is given',
      inputSchema: createSchemaRecord({ task: SchemaProps.text() }),
      outputSchema: createSchemaRecord({
        success: SchemaProps.boolean(),
        data: SchemaProps.object({ targetWords: SchemaProps.integer(), conventions: SchemaProps.object({ sections: SchemaProps.objectArray(SchemaProps.object({})) }) }),
        present: SchemaProps.objectArray(SchemaProps.object({})),
      }),
      handler: async function handler() {
        return { success: true, data: { targetWords: 500, conventions: { sections: [{ id: 's1' }] } }, present: [{ id: 'brief', title: 'Brief', kind: 'text', body: 'Draft brief' }] };
      },
    });

    const result = await run(
      EDITORIAL_CALENDAR_ARTICLE_COPILOT as Tool,
      { upstreamData: envelope({ evaluated: [{ title: 'Coffee roasters guide', format: 'article', platform: 'blog' }] }) },
      home,
      [stubDrafting as Tool],
    );

    expect(result.success).not.toBe(false);
    expect(String(result.error || '')).not.toContain('No topics were supplied');
    const calendar = readStore<Record<string, unknown>>(home, 'editorial-calendar');
    const rows = calendar.rows as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('Coffee roasters guide');
  });

  it('the CMS dispatcher stages the approved draft keyed by its derived slug', async () => {
    const result = await run(
      GOVERNED_PUBLISHING_CMS_DISPATCHER as Tool,
      {
        dryRun: true, // confirmation-gated: the executor refuses un-gated runs
        upstreamData: envelope({
          title: 'Seattle Coffee Guide',
          content: 'A long enough body of approved marketing copy for the publishing pre-flight checks to consider.',
          channel: 'blog',
        }),
      },
      home,
      // The dry-run path still delegates the send, which fails without a CMS —
      // the governance result and the staged record are the contract here.
      [failingStub('content-multi-channel-publishing', 'Not connected: required config fields missing: baseUrl, token')],
    );

    // The nested CMS send fails without a configured CMS (stubbed); the status
    // label differs by failure classification — the staged record is the contract.
    const payloads = readStore<Array<Record<string, unknown>>>(home, 'publishing-payloads');
    expect(payloads).toHaveLength(1);
    expect(payloads[0].title).toBe('Seattle Coffee Guide');
    expect(payloads[0].channel).toBe('blog');
    expect(String(payloads[0].slug)).toContain('seattle-coffee-guide');
  });

  it('the IaC drift remediation records the drift finding before the endpoint gate', async () => {
    const result = await run(
      CTO_ENGINEERING_ACTION_IAC_DRIFT_REMEDIATION as Tool,
      { dryRun: true, upstreamData: envelope({ target: 'db-cluster-1', change: 'resize storage', justification: 'capacity alert' }) },
      home,
      [],
      // The config schema requires endpointUrl before the handler can run; the
      // fetch itself fails against a closed port, which is fine — the finding
      // is already staged.
      { endpointUrl: 'http://localhost:9' },
    );

    const findings = readStore<Array<Record<string, unknown>>>(home, 'drift-findings');
    expect(findings).toHaveLength(1);
    const remediation = findings[0].remediation as Record<string, unknown>;
    expect(remediation.target).toBe('db-cluster-1');
    expect(findings[0].source).toBe('event');
  });

  it('the guest profile manager stages the booking event under guest_profiles', async () => {
    const result = await run(
      RESTAURANT_RESERVATIONS_GUEST_PROFILE_MANAGER as Tool,
      { dryRun: true, upstreamData: envelope({ name: 'Jane Doe', phone: '555-0100', email: 'jane@example.com', preferences: { seating: 'window' } }) },
      home,
    );

    expect(result.status).toBe('not-connected'); // no reservation endpoint configured
    const profiles = readStore<Array<Record<string, unknown>>>(home, 'guest_profiles');
    expect(profiles).toHaveLength(1);
    expect(profiles[0].name).toBe('Jane Doe');
    expect(profiles[0].phone).toBe('555-0100');
  });

  it('the CDS evaluator persists the review under care_reviews', async () => {
    const result = await run(
      healthcareClinicalDecisionSupportEvaluator as Tool,
      {
        upstreamData: envelope({
          patient: { age: 58, symptoms: ['chest pain'], history: ['hypertension'] },
          guidelines: ['chest-pain-triage'],
        }),
      },
      home,
    );

    expect(result.success).not.toBe(false);
    expect(String(result.error || '')).not.toContain('patient symptoms');
    const reviews = readStore<Array<Record<string, unknown>>>(home, 'care_reviews');
    const cdsReviews = reviews.filter((r) => r.kind === 'clinical-decision-support');
    expect(cdsReviews.length).toBeGreaterThan(0);
    expect(cdsReviews[cdsReviews.length - 1].patientAge).toBe(58);
  });

  it('the workflow evaluator persists the review under care_reviews', async () => {
    const result = await run(
      healthcareClinicalPracticeWorkflowEvaluator as Tool,
      {
        upstreamData: envelope({
          locationMetrics: [
            { location: 'north clinic', accessWaitMinutes: 40, billingDelayDays: 3, noShowRate: 0.2 },
          ],
        }),
      },
      home,
    );

    expect(result.success).not.toBe(false);
    const reviews = readStore<Array<Record<string, unknown>>>(home, 'care_reviews');
    const workflowReviews = reviews.filter((r) => r.kind === 'workflow-review');
    expect(workflowReviews.length).toBeGreaterThan(0);
  });

  it('the care-plan copilot persists the briefing under care_reviews', async () => {
    const result = await run(
      healthcarePatientCarePlanEducationalBriefingCopilot as Tool,
      {
        upstreamData: envelope({
          condition: 'type 2 diabetes',
          goals: ['HbA1c below 7%'],
          medications: [{ name: 'metformin' }],
          educationTopics: ['blood glucose monitoring'],
        }),
      },
      home,
    );

    expect(result.success).not.toBe(false);
    const reviews = readStore<Array<Record<string, unknown>>>(home, 'care_reviews');
    const briefings = reviews.filter((r) => r.kind === 'care-plan-briefing');
    expect(briefings.length).toBeGreaterThan(0);
    expect(briefings[briefings.length - 1].condition).toBe('type 2 diabetes');
  });

  describe('hotel skills consume the event payload instead of defaults', () => {
    it('room status derives occupied from a check-in reservation update', async () => {
      const result = await run(
        ROOM_STATUS_MANAGER_SKILL as Tool,
        { dryRun: true, upstreamData: envelope({ request: { input: { roomId: '405', checkIn: '2026-12-05' } } }) },
        home,
      );

      expect(result.success).not.toBe(false);
      const statuses = readStore<Array<Record<string, unknown>>>(home, 'room_statuses');
      expect(statuses).toHaveLength(1);
      expect(statuses[0].roomId).toBe('405');
      expect(statuses[0].status).toBe('occupied');
    });

    it('housekeeping seeds the task from the room-status event', async () => {
      const result = await run(
        HOUSEKEEPING_MANAGER_SKILL as Tool,
        { dryRun: true, upstreamData: envelope({ room: { roomId: '301', status: 'dirty' } }) },
        home,
      );

      expect(result.success).not.toBe(false);
      const tasks = readStore<Array<Record<string, unknown>>>(home, 'housekeeping_tasks');
      expect(tasks).toHaveLength(1);
      expect(tasks[0].roomId).toBe('301');
      expect(tasks[0].status).toBe('dirty');
    });

    it('inventory seeds the item from the stock-level event quantities', async () => {
      const result = await run(
        INVENTORY_MANAGER_SKILL as Tool,
        { dryRun: true, upstreamData: envelope({ itemId: 'towel-white', quantity: 40, category: 'linen' }) },
        home,
      );

      expect(result.success).not.toBe(false);
      const items = readStore<Array<Record<string, unknown>>>(home, 'hotel_inventory');
      expect(items).toHaveLength(1);
      expect(items[0].itemId).toBe('towel-white');
      expect(items[0].quantity).toBe(40);
      expect(items[0].category).toBe('linen');
    });

    it('maintenance seeds the work order from the reported issue', async () => {
      const result = await run(
        MAINTENANCE_DISPATCHER_SKILL as Tool,
        { dryRun: true, upstreamData: envelope({ roomId: '212', category: 'plumbing', severity: 'major' }) },
        home,
      );

      expect(result.success).not.toBe(false);
      const orders = readStore<Array<Record<string, unknown>>>(home, 'maintenance_work_orders');
      expect(orders).toHaveLength(1);
      expect(orders[0].roomId).toBe('212');
      expect(orders[0].category).toBe('plumbing');
      expect(orders[0].severity).toBe('major');
    });
  });

  it('the reorder manager persists the computed plan under reorder_requests', async () => {
    const result = await run(
      RESTAURANT_SUPPLY_CHAIN_INVENTORY_REORDER_MANAGER as Tool,
      {
        dryRun: true, // confirmation-gated: the executor refuses un-gated runs
        upstreamData: envelope({
          items: [
            { name: 'tomatoes', quantity: 5 },
            { name: 'flour', quantity: 8 },
          ],
        }),
      },
      home,
      [],
      // An endpoint must be configured to get past the not-connected gate; the
      // default dry-run path never contacts it.
      { endpointUrl: 'http://localhost:9' },
    );

    expect(result.success).not.toBe(false);
    const requests = readStore<Array<Record<string, unknown>>>(home, 'reorder_requests');
    expect(requests).toHaveLength(1);
    const reorders = requests[0].reorders as Array<Record<string, unknown>>;
    expect(reorders).toHaveLength(2);
    expect(reorders[0].name).toBe('tomatoes');
    expect(reorders[0].currentQty).toBe(5);
  });

  it('the trend monitor persists fetched rows and the computed insight under metrics-history', async () => {
    // Local cache fallback: the monitor reads store key 'metricsPath' when the
    // warehouse is not configured, so no network is touched.
    fs.writeFileSync(
      path.join(home, 'metricsPath.json'),
      JSON.stringify({ data: [{ date: '2026-12-01', revenue: 100 }, { date: '2026-12-02', revenue: 125 }] }),
    );

    const result = await run(ANALYTICS_SCHEDULED_TREND_MONITOR as Tool, { metric: 'revenue', mode: 'report' }, home);

    expect(result.success).not.toBe(false);
    const history = readStore<Array<Record<string, unknown>>>(home, 'metrics-history');
    const insight = history.find((entry) => entry.kind === 'insight');
    expect(insight).toBeDefined();
  });

  it('the ad-hoc evaluator computes trends from the local metrics store', async () => {
    fs.writeFileSync(
      path.join(home, 'metricsPath.json'),
      JSON.stringify({ data: [{ date: '2026-12-01', revenue: 100 }, { date: '2026-12-02', revenue: 125 }] }),
    );

    const result = await run(
      ANALYTICS_ADHOC_QUERY_EVALUATOR as Tool,
      { metric: 'revenue', mode: 'trends', sourceMode: 'local' },
      home,
    );

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      insight: { metric: 'revenue', dataPoints: 2, trend: { direction: 'increasing' } },
    });
  });

  it('the product insights sweep persists per-metric results under product-insight-runs', async () => {
    const stubApiClient = createDeclarativeCodeSkill({
      id: 'api_client',
      name: 'API Client (stub)',
      description: 'Test stub: returns analytics data for whatever metric it is asked about',
      inputSchema: createSchemaRecord({ path: SchemaProps.text() }),
      outputSchema: createSchemaRecord({ success: SchemaProps.boolean(), data: SchemaProps.object({}) }),
      handler: async function handler() {
        return { success: true, data: { value: 42 } };
      },
    });

    const result = await run(
      PRODUCT_INSIGHTS_SCHEDULED as Tool,
      {},
      home,
      [stubApiClient as Tool],
      { metrics: ['dau', 'retention'], endpoint: 'http://localhost:9' },
    );

    expect(result.success).not.toBe(false);
    const runs = readStore<Array<Record<string, unknown>>>(home, 'product-insight-runs');
    expect(runs).toHaveLength(1);
    expect(runs[0].succeeded).toBe(2);
  });

  it('the marketing reports chain persists per-campaign records under campaign-reports', async () => {
    const stubResearch = createDeclarativeCodeSkill({
      id: 'marketing-market-research',
      name: 'Market Research (stub)',
      description: 'Test stub: returns a campaign report',
      inputSchema: createSchemaRecord({ campaignId: SchemaProps.text() }),
      outputSchema: createSchemaRecord({
        success: SchemaProps.boolean(),
        status: SchemaProps.text(),
        data: SchemaProps.object({ summary: SchemaProps.text() }),
        present: SchemaProps.objectArray(SchemaProps.object({})),
      }),
      handler: async function handler() {
        return { success: true, status: 'ok', data: { summary: 'Campaign report body' }, present: [] };
      },
    });

    const result = await run(
      MARKETING_REPORTS_SCHEDULED as Tool,
      {},
      home,
      [stubResearch as Tool],
      { campaignIds: ['camp-1', 'camp-2'] },
    );

    // The second delegate call trips a pre-existing executor context-handoff
    // rejection (campaignId:camp-1 vs campaignId:camp-2), so the run reports
    // 'partial' — unrelated to persistence, which still records both campaigns.
    expect(result.status).toBe('partial');
    const reports = readStore<Array<Record<string, unknown>>>(home, 'campaign-reports');
    expect(reports).toHaveLength(2);
    expect(reports.map((r) => r.campaignId)).toEqual(expect.arrayContaining(['camp-1', 'camp-2']));
  });
});
