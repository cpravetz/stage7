import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { createDeclarativeCodeSkill, createCodeSkill, createSchemaRecord, SchemaProps } from '../src/data/skills/code-skill-factory';
import { ToolExecutor } from '../src/services/ToolExecutor';
import { TriggerExecutionEngine } from '../src/services/TriggerExecutionEngine';
import { runTraceFor } from '../src/services/RunTrace';
import { buildCatalog } from '../src/adk/bootstrap';
import { allBlueprintSkills } from '../src/adk/types';
import { RESUME_TEMPLATE_MANAGER, JOB_MARKET_POSITIONING_EVALUATOR, JOB_DISCOVERY_FIT_RANKING, CAREER_APPLY_EXECUTE, CAREER_PIPELINE_REPORT } from '../src/assistants/career';
import { Tool } from '../src/types';

function textSchema(): ReturnType<typeof createSchemaRecord> {
  return createSchemaRecord({ seed: SchemaProps.text() });
}

function successSchema(): ReturnType<typeof createSchemaRecord> {
  return createSchemaRecord({ success: SchemaProps.boolean() });
}

function valueSchema(): ReturnType<typeof createSchemaRecord> {
  return createSchemaRecord({
    success: SchemaProps.boolean(),
    data: SchemaProps.object({ value: SchemaProps.number() }),
  });
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 20000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for the downstream event dispatch');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('Fix D: real data-dependency edges reach their consumers', () => {
  function catalogueRegistry(): Map<string, Tool> {
    const catalog = buildCatalog();
    const registry = new Map<string, Tool>();
    for (const id of catalog.order) {
      const blueprint = catalog.blueprints.get(id);
      if (!blueprint) continue;
      for (const skill of allBlueprintSkills(blueprint)) registry.set(skill.id, skill);
    }
    return registry;
  }

  it('wires the catalogue edge: a rankings refresh reaches the Market Positioning Advisor', () => {
    const executor = new ToolExecutor(catalogueRegistry());

    const downstream = executor.findDownstreamEventTriggers('career.job_search.ranked');
    expect(downstream.map((tool) => tool.id)).toEqual(['career-job-market-positioning-evaluator']);
  });

  it('wires the catalogue edge: an application submission reaches the Pipeline Report', () => {
    const executor = new ToolExecutor(catalogueRegistry());

    const downstream = executor.findDownstreamEventTriggers('career.application.submitted');
    expect(downstream.map((tool) => tool.id)).toEqual(['career-pipeline-report']);
  });

  it('dispatches the Advisor once when a Search & Fit Ranking run refreshes the listings store', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fixd-ranked-trigger-'));
    const priorHome = process.env.ASSISTANT_HOME;
    process.env.ASSISTANT_HOME = tmpHome;
    try {
      const { createInMemoryEventLog } = await import('../src/services/EventLog');
      const log = createInMemoryEventLog();
      // Declarative stubs for discovery and rank so the fit-ranking run's own
      // delegates answer deterministically without touching the network.
      const stubDiscovery = createDeclarativeCodeSkill({
        id: 'career-job-discovery',
        name: 'Job Discovery (stub)',
        description: 'Test stub: returns a fixed listing',
        inputSchema: textSchema(),
        outputSchema: createSchemaRecord({
          success: SchemaProps.boolean(),
          data: SchemaProps.object({ listings: SchemaProps.objectArray(SchemaProps.object({})) }),
        }),
        handler: async function handler() {
          return { success: true, data: { listings: [{ id: 'j1', title: 'Senior Engineer', company: 'TechCo' }] } };
        },
      });
      const stubRank = createDeclarativeCodeSkill({
        id: 'career-rank',
        name: 'Rank Opportunities (stub)',
        description: 'Test stub: ranks whatever listings it is given',
        inputSchema: textSchema(),
        outputSchema: createSchemaRecord({
          success: SchemaProps.boolean(),
          data: SchemaProps.object({ ranked: SchemaProps.objectArray(SchemaProps.object({})) }),
        }),
        handler: async function handler(input) {
          const items = (input as { items?: unknown[] }).items || [];
          return { success: true, data: { ranked: items } };
        },
      });
      const registry = new Map<string, Tool>([
        [JOB_DISCOVERY_FIT_RANKING.id, JOB_DISCOVERY_FIT_RANKING],
        [JOB_MARKET_POSITIONING_EVALUATOR.id, JOB_MARKET_POSITIONING_EVALUATOR],
        [stubDiscovery.id, stubDiscovery],
        [stubRank.id, stubRank],
      ]);

      const executor = new ToolExecutor(registry, undefined, log);
      // Only the event dispatch is captured. The fit-ranking run's own delegates
      // (discovery, rank) go through the real nested path so its handler runs
      // end-to-end; the Advisor must not re-run its analysis here.
      const downstreamCalls: Array<{ toolId: string; input: Record<string, unknown> }> = [];
      (executor as unknown as { events: { nestedExecutor: unknown } }).events.nestedExecutor = async (
        toolId: string,
        input: Record<string, unknown>,
      ) => {
        downstreamCalls.push({ toolId, input });
        return { success: true };
      };

      const execution = await executor.execute(JOB_DISCOVERY_FIT_RANKING, { jobTitles: ['Senior Engineer'] });
      expect(execution.status).toBe('completed');

      // Dispatch is fire-and-forget; wait for the downstream run to land.
      const deadline = Date.now() + 20000;
      while (downstreamCalls.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      // Exactly one subscriber ran, and it was the Advisor.
      expect(downstreamCalls.map((call) => call.toolId)).toEqual(['career-job-market-positioning-evaluator']);

      // The event the log holds is the declared id — declared wins, so the
      // write-derived career.job-listing.updated and the derived completion id
      // never appear alongside it.
      const events = await log.recent();
      const ranked = events.filter((event) => event.id === 'career.job_search.ranked');
      expect(ranked).toHaveLength(1);
      expect(ranked.every((event) => event.kind === 'declared' && event.status === 'completed')).toBe(true);
    } finally {
      if (priorHome === undefined) delete process.env.ASSISTANT_HOME;
      else process.env.ASSISTANT_HOME = priorHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 60000);

  it('dispatches the Pipeline Report once on a real application submission', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fixd-submitted-trigger-'));
    const priorHome = process.env.CAREER_HOME;
    process.env.CAREER_HOME = tmpHome;
    try {
      // The stored listing the submission is filed against.
      fs.mkdirSync(path.join(tmpHome, 'listings'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpHome, 'listings', 'default.json'),
        JSON.stringify({ listings: [{ id: 'j1', title: 'Senior Engineer', company: 'TechCo', applyUrl: 'https://jobs.example/j1' }] }),
      );

      const { createInMemoryEventLog } = await import('../src/services/EventLog');
      const log = createInMemoryEventLog();
      const registry = new Map<string, Tool>([
        [CAREER_APPLY_EXECUTE.id, CAREER_APPLY_EXECUTE],
        [CAREER_PIPELINE_REPORT.id, CAREER_PIPELINE_REPORT],
      ]);
      const executor = new ToolExecutor(registry, undefined, log);
      const downstreamCalls: Array<{ toolId: string; input: Record<string, unknown> }> = [];
      (executor as unknown as { events: { nestedExecutor: unknown } }).events.nestedExecutor = async (
        toolId: string,
        input: Record<string, unknown>,
      ) => {
        downstreamCalls.push({ toolId, input });
        return { success: true };
      };

      // confirmBeforeSend skill: a live submission needs confirmation, and a dry
      // run must not announce the submission event at all.
      const execution = await executor.execute(CAREER_APPLY_EXECUTE, {
        confirmation: true,
        dryRun: false,
        targetRoles: ['j1'],
      });
      expect(execution.status).toBe('completed');

      const deadline = Date.now() + 20000;
      while (downstreamCalls.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      expect(downstreamCalls.map((call) => call.toolId)).toEqual(['career-pipeline-report']);

      const events = await log.recent();
      const submitted = events.filter((event) => event.id === 'career.application.submitted');
      expect(submitted).toHaveLength(1);
      expect(submitted.every((event) => event.kind === 'declared' && event.status === 'completed')).toBe(true);
    } finally {
      if (priorHome === undefined) delete process.env.CAREER_HOME;
      else process.env.CAREER_HOME = priorHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 60000);

  it('does not dispatch the Pipeline Report on a dry-run preview', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fixd-dryrun-'));
    const priorHome = process.env.CAREER_HOME;
    process.env.CAREER_HOME = tmpHome;
    try {
      fs.mkdirSync(path.join(tmpHome, 'listings'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpHome, 'listings', 'default.json'),
        JSON.stringify({ listings: [{ id: 'j1', title: 'Senior Engineer', company: 'TechCo' }] }),
      );

      const { createInMemoryEventLog } = await import('../src/services/EventLog');
      const log = createInMemoryEventLog();
      const registry = new Map<string, Tool>([
        [CAREER_APPLY_EXECUTE.id, CAREER_APPLY_EXECUTE],
        [CAREER_PIPELINE_REPORT.id, CAREER_PIPELINE_REPORT],
      ]);
      const executor = new ToolExecutor(registry, undefined, log);
      const downstreamCalls: Array<{ toolId: string; input: Record<string, unknown> }> = [];
      (executor as unknown as { events: { nestedExecutor: unknown } }).events.nestedExecutor = async (
        toolId: string,
        input: Record<string, unknown>,
      ) => {
        downstreamCalls.push({ toolId, input });
        return { success: true };
      };

      const execution = await executor.execute(CAREER_APPLY_EXECUTE, { dryRun: true, targetRoles: ['j1'] });
      expect(execution.status).toBe('completed');

      // Give any (wrong) dispatch ample time to land before asserting none did.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(downstreamCalls).toEqual([]);

      // The preview is still visible, but only as the generic completion event —
      // never as the submission the report subscribes to.
      const events = await log.recent();
      expect(events.map((event) => event.id)).toEqual(['career.career-application-execution.completed']);
    } finally {
      if (priorHome === undefined) delete process.env.CAREER_HOME;
      else process.env.CAREER_HOME = priorHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 60000);
});

describe('OD-35 D8: executionId-correlated run tracing', () => {
  // executionId doubles as the idempotency key: a rerun with a used id returns
  // the stored record without executing, so every run in this block uses a
  // fresh id and asserts on that run's own trace.
  const fanoutRunId = () => `exec-trace-fanout-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

  it('records the run: started, skipped (no subscribers), completed — all keyed by executionId', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);
    const emitter = createDeclarativeCodeSkill({
      id: 'trace-solo-skill',
      name: 'Trace Solo Skill',
      description: 'Emits an event nobody subscribes to',
      emitEvent: 'trace-solo-event',
      inputSchema: textSchema(),
      outputSchema: successSchema(),
      handler: async function handler() {
        return { success: true };
      },
    });
    registry.set(emitter.id, emitter);

    const runId = fanoutRunId();
    const exec = await executor.execute(emitter, { seed: 'x' }, { executionId: runId });
    expect(exec.status).toBe('completed');

    const trace = runTraceFor(runId);
    const started = trace.find((entry) => entry.event === 'run.started');
    expect(started).toBeDefined();
    expect(started!.detail?.toolId).toBe('trace-solo-skill');
    const skipped = trace.find((entry) => entry.event === 'event.skipped');
    expect(skipped).toBeDefined();
    expect(skipped!.reason).toBe('no-subscribers');
    expect(skipped!.detail?.eventId).toBe('trace-solo-event');
    const completed = trace.find((entry) => entry.event === 'run.completed');
    expect(completed).toBeDefined();
  });

  it('joins a dispatch fan-out to the run that emitted the event, with the downstream outcome', async () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);
    const emitter = createDeclarativeCodeSkill({
      id: 'trace-upstream-skill',
      name: 'Trace Upstream Skill',
      description: 'Emits the event a downstream skill subscribes to',
      emitEvent: 'trace-upstream-event',
      inputSchema: textSchema(),
      outputSchema: successSchema(),
      handler: async function handler() {
        return { success: true };
      },
    });
    const downstream = createDeclarativeCodeSkill({
      id: 'trace-downstream-skill',
      name: 'Trace Downstream Skill',
      description: 'Runs on the upstream event',
      inputSchema: textSchema(),
      outputSchema: successSchema(),
      triggers: [{ kind: 'event', eventId: 'trace-upstream-event' }],
      handler: async function handler() {
        return { success: true };
      },
    });
    registry.set(emitter.id, emitter);
    registry.set(downstream.id, downstream);

    const runId = fanoutRunId();
    const exec = await executor.execute(emitter, { seed: 'x' }, { executionId: runId });
    expect(exec.status).toBe('completed');

    const dispatched = await waitFor(() =>
      runTraceFor(runId).find((entry) => entry.event === 'event.dispatched'),
    );
    expect(dispatched!.detail?.toolId).toBe('trace-downstream-skill');
    expect(dispatched!.detail?.eventId).toBe('trace-upstream-event');
    expect(dispatched!.detail?.outcome).toBe('success');
  }, 30000);

  it('traces the approval→stale transition with the reason it was refused (review D8)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createInMemoryPendingApprovalStore } = require('../src/services/PendingApprovalStore') as Record<string, any>;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createPendingApproval } = require('../src/adk/approvals') as Record<string, any>;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const express = require('express') as typeof import('express');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const request = require('supertest') as typeof import('supertest');

    const store = createInMemoryPendingApprovalStore();
    const runId = fanoutRunId();
    await store.save(createPendingApproval({
      executionId: runId,
      toolId: 'trace-stale-skill',
      toolName: 'Trace Stale Skill',
      assistantId: 'career',
      triggerKind: 'user',
      input: {},
      config: { threshold: 1 },
    }));

    // The stale flip lives in the approvals route, whose executor comes from
    // the shared instance; stand in an executor that shares only the store.
    jest.resetModules();
    jest.doMock('../src/utils/sharedInstance', () => ({
      toolRegistry: { get: () => undefined },
      executor: { pendingApprovals: store },
    }));
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const approvalsRouter = require('../src/routes/approvals').default;
      const app = express();
      app.use(express.json());
      app.use('/api', approvalsRouter);

      // Approving with a config other than the one the card showed is what
      // flips the record stale — the same check that keeps a stale card from
      // executing something it was never shown.
      const res = await request(app)
        .post(`/api/approvals/${runId}/approve`)
        .set('x-stage7-tenant-id', 'tenant-trace')
        .send({ config: { threshold: 2 } });
      expect(res.status).toBe(409);
    } finally {
      jest.dontMock('../src/utils/sharedInstance');
      jest.resetModules();
    }

    const stale = runTraceFor(runId).find((entry) => entry.event === 'approval.stale');
    expect(stale).toBeDefined();
    expect(stale!.phase).toBe('approval');
    expect(stale!.reason).toBe('config-changed-after-card');
    expect(stale!.detail?.toolId).toBe('trace-stale-skill');
    expect(stale!.detail?.changed).toEqual(['config']);
    // The stored record says why, in the same words the 409 returns.
    const record = await store.get(runId);
    expect(record.status).toBe('stale');
  });
});
