import express, { Application } from 'express';
import request from 'supertest';
import toolsRouter from '../src/routes/tools';
import fs from 'fs';
import os from 'os';
import path from 'path';

describe('Inter-skill reference data handoff', () => {
  const app: Application = express();
  app.use(express.json());
  app.use('/', toolsRouter);

  // Pin the root the endpoint resolves (utils/persistenceRoot.ts): the old
  // /tmp/career fallback was a coincidence this test relied on — nothing in
  // the resolution rule points there anymore.
  const careerHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-handoff-career-'));
  beforeAll(() => {
    process.env.ASSISTANT_HOME = careerHome;
  });
  afterAll(() => {
    delete process.env.ASSISTANT_HOME;
    fs.rmSync(careerHome, { recursive: true, force: true });
  });
  const listingsPath = path.join(careerHome, 'listings', 'default.json');

  beforeEach(() => {
    fs.mkdirSync(path.dirname(listingsPath), { recursive: true });
    fs.writeFileSync(
      listingsPath,
      JSON.stringify({
        listings: [
          {
            id: 'job_123',
            title: 'Senior Software Engineer',
            company: 'Acme Corp',
            location: 'Remote',
            applyUrl: 'https://example.com/apply/123',
          },
          {
            id: 'job_456',
            title: 'Principal Product Manager',
            company: 'TechCorp',
            location: 'New York, NY',
            applyUrl: 'https://example.com/apply/456',
          },
        ],
        total: 2,
        generatedAt: new Date().toISOString(),
      }),
      'utf-8'
    );
  });

  afterEach(() => {
    try {
      if (fs.existsSync(listingsPath)) {
        fs.unlinkSync(listingsPath);
      }
    } catch { /* cleanup is best-effort in tests */ }
  });

  it('serves job search reference data from the listings store via GET /tools/reference-data/:sourceId', async () => {
    const response = await request(app)
      .get('/tools/reference-data/career-job-discovery-fit-ranking')
      .expect(200);

    expect(response.body).toHaveProperty('success', true);
    expect(response.body.data).toBeDefined();
    expect(Array.isArray(response.body.data.listings)).toBe(true);
    expect(response.body.data.listings.length).toBe(2);
    expect(response.body.data.listings[0]).toMatchObject({
      id: 'job_123',
      title: 'Senior Software Engineer',
      company: 'Acme Corp',
    });
  });

  it('returns empty listings array gracefully when no reference data exists', async () => {
    try {
      if (fs.existsSync(listingsPath)) {
        fs.unlinkSync(listingsPath);
      }
    } catch { /* cleanup is best-effort in tests */ }

    const response = await request(app)
      .get('/tools/reference-data/nonexistent-skill-id')
      .expect(200);

    expect(response.body).toHaveProperty('success', true);
    expect(response.body.data.listings).toEqual([]);
  });
});

describe('cross-skill visibility through the shared career store keys (OD-24 D2)', () => {
  // The reference endpoint above proves the frontend handoff; this suite proves
  // the skill-to-skill handoff: each context stands in for one skill run, and a
  // record written through one key must be readable through the same key by the
  // next run — which is exactly what the per-skill legacy keys broke.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const runtime = require('../src/adk/shared/stage7-runtime.js') as {
    createRuntimeContext: (opts?: Record<string, unknown>) => any;
  };

  const ORIGINAL_ASSISTANT_HOME = process.env.ASSISTANT_HOME;
  const ORIGINAL_ARTIFACTS_URL = process.env.ARTIFACTS_URL;
  let home = '';

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-handoff-home-'));
    process.env.ASSISTANT_HOME = home;
    delete process.env.ARTIFACTS_URL;
  });

  afterEach(() => {
    if (ORIGINAL_ASSISTANT_HOME === undefined) delete process.env.ASSISTANT_HOME;
    else process.env.ASSISTANT_HOME = ORIGINAL_ASSISTANT_HOME;
    if (ORIGINAL_ARTIFACTS_URL === undefined) delete process.env.ARTIFACTS_URL;
    else process.env.ARTIFACTS_URL = ORIGINAL_ARTIFACTS_URL;
    try {
      fs.rmSync(home, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it('a listing saved on listings/default by one skill is visible unchanged to the next', () => {
    // Job Discovery's write shape: the ranked envelope.
    const discovery = runtime.createRuntimeContext({});
    discovery.store.save('listings/default', {
      listings: [{ id: 'job_1', title: 'Engineer', company: 'Acme' }],
      total: 1,
      generatedAt: new Date().toISOString(),
    });

    // Fit Ranking's read: same key, same records, no re-discovery.
    const fitRanking = runtime.createRuntimeContext({});
    const parsed = fitRanking.store.load('listings/default', null);
    expect(parsed.listings.map((l: any) => l.id)).toEqual(['job_1']);

    // Fit Ranking merges its scores and writes back; Application Execution sees both.
    parsed.listings[0].score = 0.91;
    fitRanking.store.save('listings/default', parsed);
    const application = runtime.createRuntimeContext({});
    const forApply = application.store.load('listings/default', []);
    expect(forApply.listings[0]).toMatchObject({ id: 'job_1', score: 0.91 });
  });

  it('a profile saved under profiles/<id> is readable by the skills that consume it', () => {
    // Profile Intake's write shape.
    const intake = runtime.createRuntimeContext({});
    intake.store.save('profiles/default', {
      id: 'default',
      personal: { name: 'Alex' },
      targetTitles: ['Engineering Manager'],
    });

    // Fit Ranking and career-rank both read the same canonical key.
    const fitRanking = runtime.createRuntimeContext({});
    const profile = fitRanking.store.load('profiles/default', {});
    expect(profile.targetTitles).toEqual(['Engineering Manager']);

    const rank = runtime.createRuntimeContext({});
    expect(rank.store.load('profiles/' + 'default', {})).toMatchObject({ personal: { name: 'Alex' } });
  });
});

describe('typed handoff contracts project cross-assistant payloads (OD-35 D5)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const handoffs = require('../src/adk/handoffs') as {
    registerHandoffContract: (c: { fromAssistant: string; toAssistant: string; projection: string[] }) => void;
    clearHandoffContracts: () => void;
    projectHandoffPayload: (c: unknown, payload: unknown) => { applied: boolean; payload: unknown; missing: string[] };
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ToolEventDispatcher } = require('../src/services/ToolEventDispatcher') as {
    ToolEventDispatcher: new (registry: Map<string, unknown>) => {
      dispatchUpstreamEvents: (args: Record<string, unknown>) => Promise<void>;
    };
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createDeclarativeCodeSkill } = require('../src/adk/code-skill-factory') as {
    createDeclarativeCodeSkill: (spec: Record<string, unknown>) => { id: string };
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createSchemaRecord, SchemaProps } = require('../src/adk/code-skill-factory') as Record<string, any>;

  afterEach(() => {
    handoffs.clearHandoffContracts();
  });

  // Fan-out is fire-and-forget: the dispatch resolves after the call returns.
  const waitFor = async <T>(read: () => T | undefined, timeoutMs = 5000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = read();
      if (value !== undefined) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('condition not reached before timeout');
  };

  const textSchema = () => createSchemaRecord({ seed: SchemaProps.text() });
  const successSchema = () => createSchemaRecord({ success: SchemaProps.boolean() });

  it('projection keeps declared keys, drops undeclared keys, and reports missing ones', () => {
    const contract = { fromAssistant: 'a', toAssistant: 'b', projection: ['id', 'title'] };
    const result = handoffs.projectHandoffPayload(contract, { id: 1, title: 'x', secret: 'nope' });
    expect(result.applied).toBe(true);
    expect(result.payload).toEqual({ id: 1, title: 'x' });
    expect(result.missing).toEqual([]);

    const partial = handoffs.projectHandoffPayload(contract, { id: 1, secret: 'nope' });
    expect(partial.payload).toEqual({ id: 1 });
    expect(partial.missing).toEqual(['title']);

    const noContract = handoffs.projectHandoffPayload(undefined, { id: 1, secret: 'stays' });
    expect(noContract.applied).toBe(false);
    expect(noContract.payload).toEqual({ id: 1, secret: 'stays' });
  });

  it('a declared contract projects the payload at event fan-out; no contract crosses whole', async () => {
    const registry = new Map<string, unknown>();
    // A stub event log keeps the suite focused on what crosses the boundary;
    // the persistence of fan-out events is covered by the executor suites.
    const stubEventLog = { append: async () => undefined } as unknown;
    // The nested executor is the boundary this suite pins: what arrives in
    // `nestedInput` is exactly what crossed, post-projection.
    const received: unknown[] = [];
    const nestedExecutor = async (_toolId: string, input: unknown) => {
      received.push(input);
      return { success: true };
    };
    const dispatcher = new (ToolEventDispatcher as unknown as new (
      registry: Map<string, unknown>,
      eventLog: unknown,
      nestedExecutor: (toolId: string, input: unknown) => Promise<unknown>,
    ) => {
      dispatchUpstreamEvents: (
        tool: unknown,
        output: unknown,
        workspaceId?: string,
        assistantId?: string,
        executionId?: string,
        input?: Record<string, unknown>,
      ) => void;
    })(registry, stubEventLog, nestedExecutor) as unknown as {
      dispatchUpstreamEvents: (
        tool: unknown,
        output: unknown,
        workspaceId?: string,
        assistantId?: string,
        executionId?: string,
        input?: Record<string, unknown>,
      ) => void;
    };
    const downstream = createDeclarativeCodeSkill({
      id: 'receiver-y',
      name: 'Receiver',
      description: 'Consumes the upstream event',
      inputSchema: textSchema(),
      outputSchema: successSchema(),
      triggers: [{ kind: 'event', eventId: 'handoff-d5-event' }],
      handler: async function handler() {
        return { success: true };
      },
    });
    registry.set(downstream.id, downstream);

    const emitter = createDeclarativeCodeSkill({
      id: 'emitter-x',
      name: 'Emitter',
      description: 'Emits the event the receiver subscribes to',
      emitEvent: 'handoff-d5-event',
      inputSchema: textSchema(),
      outputSchema: successSchema(),
      handler: async function handler() {
        return { success: true };
      },
    });

    // Neither tool is in the workflow catalog, so the receiver's owner falls
    // back to the dispatcher's 'unassigned' default while the emitter's comes
    // from the run's assistantId — the boundary the contract has to name.
    handoffs.registerHandoffContract({ fromAssistant: 'emitter-x', toAssistant: 'unassigned', projection: ['id'] });
    dispatcher.dispatchUpstreamEvents(emitter, { id: 7, secret: 'never' }, undefined, 'emitter-x', 'exec-d5-1', { seed: 'x' });
    await waitFor(() => (received.length > 0 ? received[0] : undefined));
    expect(received).toHaveLength(1);
    // The nested executor receives an envelope; the projected payload rides in
    // `upstreamData` — the secret key did not cross.
    expect((received[0] as Record<string, unknown>).upstreamData).toEqual({ id: 7 });

    handoffs.clearHandoffContracts();
    dispatcher.dispatchUpstreamEvents(emitter, { id: 8, secret: 'kept-without-contract' }, undefined, 'emitter-x', 'exec-d5-2', { seed: 'x' });
    await waitFor(() => (received.length > 1 ? received[1] : undefined));
    expect(received).toHaveLength(2);
    expect((received[1] as Record<string, unknown>).upstreamData).toEqual({ id: 8, secret: 'kept-without-contract' });
  });
});
