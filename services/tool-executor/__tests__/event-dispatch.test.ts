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

describe('Phase 1b event dispatch wiring', () => {
  it('factory records the emitted event without subscribing the skill to it', () => {
    const tool = createDeclarativeCodeSkill({
      id: 'emitter-skill',
      name: 'Emitter Skill',
      description: 'Emits test-event when it completes',
      emitEvent: 'test-event',
      inputSchema: textSchema(),
      outputSchema: successSchema(),
      handler: async function handler(input, ctx) {
        return { success: true };
      },
    });

    // The executor reads the manifest field.
    expect((tool.manifest as Record<string, unknown>).emitEvent).toBe('test-event');

    // And the Skill must not end up subscribed to its own event. It used to: the
    // factory appended a self-subscription so the edge would show in the Overview
    // trigger graph, but a subscription is also a dispatch edge, so declaring
    // `emitEvent` made a Skill re-run itself — for a `represent` Skill, one user
    // action performed twice. `emit-event-declared` in `src/adk/validate.ts` and
    // `findDownstreamEventTriggers` in `src/services/ToolEventDispatcher.ts` both guard
    // this now.
    expect(tool.triggers ?? []).toEqual([]);
  });

  it('getEmitEventIds reads every emitEvent on the tool manifest', () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);
    const events = (executor as unknown as {
      events: { getEmitEventIds(tool: Tool, assistantId?: string): string[] };
    }).events;
    const readEmitEvent = events.getEmitEventIds.bind(events);

    const fromManifest = createCodeSkill({
      id: 'manifest-emitter',
      name: 'Manifest Emitter',
      description: 'Carries emitEvent inside the manifest',
      manifest: { sourceCode: 'console.log("{}");', emitEvent: 'manifest-event' },
      inputSchema: textSchema(),
      outputSchema: successSchema(),
    });
    expect(readEmitEvent(fromManifest)).toEqual(['manifest-event']);

    // A hand-authored tool may carry the field at the top level instead.
    const fromTopLevel = createCodeSkill({
      id: 'toplevel-emitter',
      name: 'Top Level Emitter',
      description: 'Carries emitEvent at the top level',
      manifest: { sourceCode: 'console.log("{}");' },
      inputSchema: textSchema(),
      outputSchema: successSchema(),
    });
    (fromTopLevel as unknown as Record<string, unknown>).emitEvent = 'toplevel-event';
    expect(readEmitEvent(fromTopLevel)).toEqual(['toplevel-event']);

    const silent = createCodeSkill({
      id: 'silent-tool',
      name: 'Silent Tool',
      description: 'Announces nothing in particular',
      manifest: { sourceCode: 'console.log("{}");' },
      inputSchema: textSchema(),
      outputSchema: successSchema(),
    });
    // A Skill that declared nothing still announces its completion, which is what
    // makes "every Skill that alters data emits an event" true without asking 55
    // represent Skills to declare an id they have no reason to care about. This
    // used to return undefined, which meant no run in the repo emitted anything.
    expect(readEmitEvent(silent, 'event')).toEqual(['event.silent-tool.completed']);
  });

  it('findDownstreamEventTriggers returns only subscribers of that event id', () => {
    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    // The emitter carries no triggers, so it is never its own downstream.
    const emitter = createCodeSkill({
      id: 'emitter',
      name: 'Emitter',
      description: 'Announces shared-event',
      manifest: { sourceCode: 'console.log("{}");', emitEvent: 'shared-event' },
      inputSchema: textSchema(),
      outputSchema: successSchema(),
    });
    const subscriber = createCodeSkill({
      id: 'subscriber',
      name: 'Subscriber',
      description: 'Listens for shared-event',
      manifest: { sourceCode: 'console.log("{}");' },
      inputSchema: textSchema(),
      outputSchema: successSchema(),
      triggers: [{ kind: 'event', on: 'shared-event completed', eventId: 'shared-event' }],
    });
    const unrelated = createCodeSkill({
      id: 'unrelated',
      name: 'Unrelated',
      description: 'Listens for a different event',
      manifest: { sourceCode: 'console.log("{}");' },
      inputSchema: textSchema(),
      outputSchema: successSchema(),
      triggers: [{ kind: 'event', on: 'other-event completed', eventId: 'other-event' }],
    });

    registry.set(emitter.id, emitter);
    registry.set(subscriber.id, subscriber);
    registry.set(unrelated.id, unrelated);

    expect(executor.findDownstreamEventTriggers('shared-event').map((t) => t.id)).toEqual(['subscriber']);
    expect(executor.findDownstreamEventTriggers('other-event').map((t) => t.id)).toEqual(['unrelated']);
    expect(executor.findDownstreamEventTriggers('nobody-listens')).toEqual([]);
  });

  it('TriggerExecutionEngine dispatches an event trigger to its registered consumer', async () => {
    const registry = new Map<string, Tool>();
    const tool = createDeclarativeCodeSkill({
      id: 'engine-listener',
      name: 'Engine Listener',
      description: 'Listens for engine-event',
      inputSchema: textSchema(),
      outputSchema: successSchema(),
      triggers: [{ kind: 'event', on: 'engine-event completed', eventId: 'engine-event' }],
      handler: async function handler(input, ctx) {
        return { success: true };
      },
    });
    registry.set(tool.id, tool);

    const engine = new TriggerExecutionEngine(registry);
    const seen: Array<{ toolId: string; eventId?: string }> = [];
    engine.registerConsumer('event', (toolId, trigger) => {
      seen.push({ toolId, eventId: trigger.kind === 'event' ? trigger.eventId : undefined });
    });

    const result = await engine.dispatch(tool.id, tool.triggers![0]);

    expect(result.dispatched).toBe(true);
    expect(seen).toEqual([{ toolId: 'engine-listener', eventId: 'engine-event' }]);
  });

  it('completing an emitting skill runs its downstream subscriber with the upstream output', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'event-dispatch-'));
    const recordPath = path.join(tmpDir, 'downstream-record.json');
    // The sandboxed handler reads its record path from the environment, since the
    // child process gets `process.env` but not this module's closure.
    process.env.EVENT_DISPATCH_RECORD_PATH = recordPath;

    const registry = new Map<string, Tool>();
    const executor = new ToolExecutor(registry);

    const upstream = createDeclarativeCodeSkill({
      id: 'upstream-skill',
      name: 'Upstream Skill',
      description: 'Produces a value and announces data-ready',
      emitEvent: 'data-ready',
      inputSchema: textSchema(),
      outputSchema: valueSchema(),
      handler: async function handler(input, ctx) {
        return { success: true, data: { value: 42 } };
      },
    });

    // The handler runs in a sandboxed child process, so it records the input it was
    // invoked with to a file that the test reads back.
    const downstream = createDeclarativeCodeSkill({
      id: 'downstream-skill',
      name: 'Downstream Skill',
      description: 'Consumes data-ready',
      inputSchema: createSchemaRecord({ upstreamData: SchemaProps.object({}) }),
      outputSchema: successSchema(),
      triggers: [{ kind: 'event', on: 'data-ready completed', eventId: 'data-ready' }],
      handler: async function handler(input, ctx) {
        const nodeFs = require('fs');
        nodeFs.writeFileSync(process.env.EVENT_DISPATCH_RECORD_PATH, JSON.stringify(input || null));
        return { success: true };
      },
    });

    registry.set(upstream.id, upstream);
    registry.set(downstream.id, downstream);

    try {
      const execution = await executor.execute(upstream, { seed: 'hello' });
      expect(execution.status).toBe('completed');

      // Event dispatch is fire-and-forget, so wait for the downstream run to land.
      const record = await waitFor(() =>
        fs.existsSync(recordPath)
          ? (JSON.parse(fs.readFileSync(recordPath, 'utf-8')) as Record<string, unknown>)
          : undefined,
      );

      // The upstream output really travelled across the event boundary.
      const upstreamData = record.upstreamData as { output?: string };
      expect(typeof upstreamData.output).toBe('string');
      expect(JSON.parse(upstreamData.output as string)).toMatchObject({ success: true, data: { value: 42 } });
    } finally {
      delete process.env.EVENT_DISPATCH_RECORD_PATH;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);
});

describe('OD-24 D3: a resume upload reaches the Market Positioning Advisor', () => {
  /**
   * Executor over real shipped Skills with a real event log, so emission, log
   * write, subscriber lookup and dispatch are all the real implementation. Only
   * the downstream Skill's *execution* is captured: what matters here is that the
   * dispatch happens with the right event id and the right payload, not that the
   * Advisor re-runs its own (already covered) analysis logic.
   */
  function executorFor(log: import('../src/services/EventLog').EventLog): {
    executor: ToolExecutor;
    downstreamCalls: Array<{ toolId: string; input: Record<string, unknown> }>;
  } {
    const registry = new Map<string, Tool>([
      [RESUME_TEMPLATE_MANAGER.id, RESUME_TEMPLATE_MANAGER],
      [JOB_MARKET_POSITIONING_EVALUATOR.id, JOB_MARKET_POSITIONING_EVALUATOR],
    ]);
    const executor = new ToolExecutor(registry, undefined, log);
    const downstreamCalls: Array<{ toolId: string; input: Record<string, unknown> }> = [];
    const nested = async (toolId: string, input: Record<string, unknown>) => {
      downstreamCalls.push({ toolId, input });
      return { success: true };
    };
    (executor as unknown as { events: Record<string, unknown> }).events.nestedExecutor = nested;
    return { executor, downstreamCalls };
  }

  it('wires the real catalogue edge: the manager publishes, only the Advisor subscribes', () => {
    const catalog = buildCatalog();
    const registry = new Map<string, Tool>();
    for (const id of catalog.order) {
      const blueprint = catalog.blueprints.get(id);
      if (!blueprint) continue;
      for (const skill of allBlueprintSkills(blueprint)) registry.set(skill.id, skill);
    }
    const executor = new ToolExecutor(registry);

    const downstream = executor.findDownstreamEventTriggers('career.resume.uploaded');
    expect(downstream.map((tool) => tool.id)).toEqual(['career-job-market-positioning-evaluator']);
  });

  it('dispatches the Advisor once with the upload as upstream data on a resume save', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'od24-resume-trigger-'));
    const priorHome = process.env.ASSISTANT_HOME;
    process.env.ASSISTANT_HOME = tmpHome;
    try {
      const { createInMemoryEventLog } = await import('../src/services/EventLog');
      const log = createInMemoryEventLog();
      const { executor, downstreamCalls } = executorFor(log);

      const execution = await executor.execute(RESUME_TEMPLATE_MANAGER, {
        save: true,
        name: 'Jane Doe Resume',
        type: 'resume',
        content: 'Jane Doe\nSenior Engineer\nExperience: 5 years at TechCo',
      });
      expect(execution.status).toBe('completed');

      // Dispatch is fire-and-forget; wait for the downstream run to land.
      const deadline = Date.now() + 20000;
      while (downstreamCalls.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      // Exactly one subscriber ran, and it was the Advisor.
      expect(downstreamCalls.map((call) => call.toolId)).toEqual(['career-job-market-positioning-evaluator']);

      // The event the log holds is the declared upload id — declared wins, so
      // the derived career.template.created never appears alongside it.
      const events = await log.recent();
      const completed = events.filter((event) => event.status === 'completed');
      expect(completed.map((event) => event.id)).toEqual(['career.resume.uploaded']);
      expect(completed.every((event) => event.kind === 'declared')).toBe(true);

      // The upstream payload is the emitting run's envelope, so the Advisor can
      // read the uploaded record's id and type out of it.
      const upstreamData = downstreamCalls[0].input.upstreamData as { output?: string };
      expect(typeof upstreamData.output).toBe('string');
      const emitted = JSON.parse(upstreamData.output as string) as { data?: { template?: { id?: string; type?: string } } };
      expect(emitted.data?.template).toMatchObject({ type: 'resume' });
      expect(emitted.data?.template?.id).toBeTruthy();
    } finally {
      if (priorHome === undefined) delete process.env.ASSISTANT_HOME;
      else process.env.ASSISTANT_HOME = priorHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 60000);

  it('does not dispatch the Advisor on a cover-letter save', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'od24-coverletter-'));
    const priorHome = process.env.ASSISTANT_HOME;
    process.env.ASSISTANT_HOME = tmpHome;
    try {
      const { createInMemoryEventLog } = await import('../src/services/EventLog');
      const log = createInMemoryEventLog();
      const { executor, downstreamCalls } = executorFor(log);

      const execution = await executor.execute(RESUME_TEMPLATE_MANAGER, {
        save: true,
        name: 'Jane Doe Cover Letter',
        type: 'cover-letter',
        content: 'Dear Hiring Team,\nI am applying for the platform role.',
      });
      expect(execution.status).toBe('completed');

      // Give any (wrong) dispatch ample time to land before asserting none did.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(downstreamCalls).toEqual([]);

      // The save is still visible, but only as the generic completion event.
      const events = await log.recent();
      expect(events.map((event) => event.id)).toEqual(['career.career-resume-template-manager.completed']);
    } finally {
      if (priorHome === undefined) delete process.env.ASSISTANT_HOME;
      else process.env.ASSISTANT_HOME = priorHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 60000);
});


/**
 * Fix D: the two career data-dependency edges whose consumers did not listen
 * (Audit 3, section 3 edges A and B) — the Market Positioning Advisor against
 * a refreshed listings store, and the Pipeline Report against application
 * submissions.
 */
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
