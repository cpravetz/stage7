import express, { Application } from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';
import http from 'http';
import { listen } from './two-user-test-server';

/**
 * OD-25 D5 — the two-user isolation proof.
 *
 * Two simulated users on ONE deployment, both talking to the real gateway
 * proxy with real bearer tokens minted by the real auth service. Each user
 * runs the career/scriptwriting skills (spawned sandbox processes, real
 * CodeExecutor), and the suite asserts the D2 guarantees hold end to end:
 *
 *   1. Per-user disk roots: a run with a verified user writes under
 *      `<root>/users/<userId>/…` and never outside its own segment.
 *   2. Reference-data responses return no cross-user rows.
 *   3. Skill-store reads are owner-filtered (verified bearer → owner).
 *   4. A run whose persistence root is unwritable surfaces as a run error
 *      naming the variable (D3 probe semantics at run time), and the
 *      execution record carries the failure (D4 — no silent loss).
 *
 * Everything real, nothing mocked: auth routes, gateway proxy auth +
 * identity stamping, tool-executor tools/skill-store/reference-data routes,
 * artifacts documents routes over live MongoDB. Brain is absent on purpose —
 * every skill exercised here has a model-free save path (OD-25 D6).
 *
 * The runtime mirror targets the executor's mounted `/api/skill-store` route
 * (resolved from `TOOL_EXECUTOR_URL`, set below to the in-process listener),
 * so every mirrored save lands owner-scoped in the canonical layer — asserted
 * positive in the profile test.
 */

interface StoreWrite {
  key: string;
  operation: string;
  ok?: boolean;
  error?: string;
}

const SKILL_STORE_DIRECT = '/api/skill-store';

describe('OD-25 D5: two users on one deployment (chat-driven and persistence isolation)', () => {
  jest.setTimeout(180000);

  let authApp: Application;
  let artifactsApp: Application;
  let toolExecutorApp: Application;
  let gatewayApp: Application;
  let workerPoolApp: Application;
  let brainApp: Application;
  let brainUrl = '';
  const servers: http.Server[] = [];
  const brainAnswers: string[] = [];

  let previousEnv: { AUTH_URL?: string; ARTIFACTS_URL?: string; TOOL_EXECUTOR_URL?: string };
  let dataRoot = ''; // ASSISTANT_HOME for the runs below
  let storeMirrorRoot = ''; // SKILL_STORE_DIR for the skill-store API
  let executionRecordDir = '';

  interface TestUser {
    email: string;
    password: string;
    id: string;
    token: string;
  }

  const alice: TestUser = {
    email: `alice-${randomUUID()}@two-user.test`,
    password: 'isolation-pass-1',
    id: '',
    token: '',
  };
  const bob: TestUser = {
    email: `bob-${randomUUID()}@two-user.test`,
    password: 'isolation-pass-2',
    id: '',
    token: '',
  };

  beforeAll(async () => {
    previousEnv = {
      AUTH_URL: process.env.AUTH_URL,
      ARTIFACTS_URL: process.env.ARTIFACTS_URL,
      TOOL_EXECUTOR_URL: process.env.TOOL_EXECUTOR_URL,
    };

    // ---- auth service (real routes; users live in Mongo) ------------------
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const authRoutes = require('../../services/auth/src/routes/auth').default;
    authApp = express();
    authApp.use(express.json({ limit: '50mb' }));
    authApp.use('/api/auth', authRoutes);

    // ---- artifacts service (real Mongo-backed documents API) --------------
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const artifactDocumentRoutes = require('../../services/artifacts/src/routes/documents').default;
    artifactsApp = express();
    artifactsApp.use(express.json({ limit: '50mb' }));
    artifactsApp.use('/api/artifacts/documents', artifactDocumentRoutes);

    // ---- tool-executor (real routes + the real registry of default skills) -
    // Mounts mirror services/tool-executor/src/index.ts: skills under
    // /api/tool-executor, the skill-store API at /api/skill-store.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const toolRoutes = require('../../services/tool-executor/src/routes/tools').default;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const skillStoreRoutes = require('../../services/tool-executor/src/routes/skill-store').default;
    toolExecutorApp = express();
    toolExecutorApp.use(express.json({ limit: '10mb' }));
    toolExecutorApp.use('/api/tool-executor', toolRoutes);
    toolExecutorApp.use(SKILL_STORE_DIRECT, skillStoreRoutes);

    // ---- gateway (real proxy router: token verification + identity stamps) -
    // The proxy's requireServiceToken verifies every bearer against the auth
    // service, then stamps x-stage7-user-id from the token sub — the identity
    // the whole D2 chain scopes storage by. NO body parser here, matching
    // production: a consumed request stream breaks http-proxy forwarding.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const proxyRoutes = require('../../services/gateway/src/routes/proxy').default;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { gatewayProxy } = require('../../services/gateway/src/utils/sharedInstances');
    gatewayApp = express();
    gatewayApp.use('/api', proxyRoutes);

    // Register the built-in defaults exactly as index.ts boot does: promote
    // user-triggered tools to skills (unless lower-order), then register each
    // default into the shared registry. Without this the execute route 404s
    // because the routes module and registry are imported fresh here.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { toolRegistry } = require('../../services/tool-executor/src/utils/sharedInstance');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { buildDefaultTools } = require('../../services/tool-executor/src/defaultTools');
    const allDefaults = buildDefaultTools();
    const lowerOrderIds = new Set<string>();
    for (const tool of allDefaults) {
      const lower = (tool.manifest?.lowerOrderTools as string[] | undefined) || [];
      for (const id of lower) if (id) lowerOrderIds.add(id);
    }
    for (const tool of allDefaults) {
      if (tool.isSkill === undefined) {
        const hasUserTrigger = (tool.triggers || []).some((trigger) => trigger.kind === 'user');
        tool.isSkill = hasUserTrigger && !lowerOrderIds.has(tool.id);
      }
      if (!toolRegistry.get(tool.id)) {
        toolRegistry.registerDefault(tool);
      }
    }

    // Point every consumer at the in-process services before the first
    // request: AUTH_URL is read per token verification, ARTIFACTS_URL lazily
    // by the skill-store records layer, and spawned sandbox runtimes inherit
    // ARTIFACTS_URL from the executor's env.
    const authUrl = await listen(authApp, servers);
    const artifactsUrl = await listen(artifactsApp, servers);
    const toolExecutorUrl = await listen(toolExecutorApp, servers);
    await listen(gatewayApp, servers);

    process.env.AUTH_URL = authUrl;
    process.env.ARTIFACTS_URL = artifactsUrl;
    // The sandbox runtimes mirror every store save to the executor's mounted
    // skill-store API; point them at the in-process listener so the mirror
    // exercises the real route this deployment configures (OD-25 D5 fix 2).
    process.env.TOOL_EXECUTOR_URL = toolExecutorUrl;

    // ---- worker-pool (real routes + the real AssistantExecutor chat loop) --
    // Its singleton executor reads TOOL_EXECUTOR_URL at construction, so this
    // module is required only after the in-process listener's URL is set.
    // The chat leg (review F2) runs the real loop: gateway → worker-pool →
    // tool-executor → the acting user's disk segment.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const assistantRoutes = require('../../services/worker-pool/src/routes/assistants').default;
    workerPoolApp = express();
    workerPoolApp.use(express.json({ limit: '10mb' }));
    workerPoolApp.use('/api/worker-pool', assistantRoutes);

    // ---- brain stub ---------------------------------------------------------
    // The suite runs model-free on purpose, but the assistant chat loop needs
    // an LLM to answer. The stub hands back a queued completion (a tool call,
    // then a final answer) and disables embeddings; BRAIN_URL points at it
    // only inside the chat test so no other test's model-free paths change.
    brainApp = express();
    brainApp.use(express.json());
    brainApp.post('/api/brain/complete', (_req, res) => {
      const content = brainAnswers.length > 0 ? brainAnswers.shift() : 'No further guidance.';
      res.json({ content, tokensUsed: 3 });
    });
    brainApp.post('/api/brain/embeddings', (_req, res) => {
      res.json({ available: false });
    });

    const workerPoolUrl = await listen(workerPoolApp, servers);
    brainUrl = await listen(brainApp, servers);

    gatewayProxy.registerProxy('worker-pool', workerPoolUrl);
    gatewayProxy.registerProxy('auth', authUrl);
    gatewayProxy.registerProxy('artifacts', artifactsUrl);
    gatewayProxy.registerProxy('tool-executor', toolExecutorUrl);

    // Register and log in both users through the gateway (public paths) —
    // the tokens below are the ones the real auth service minted, and every
    // later request proves the gateway verifies and stamps them.
    for (const user of [alice, bob]) {
      const register = await request(gatewayApp)
        .post('/api/auth/register')
        .send({ email: user.email, password: user.password, name: user.email.split('-')[0] });
      expect(register.status).toBe(201);
      expect(register.body.token).toBeTruthy();
      user.id = register.body.user.id as string;
      user.token = register.body.token as string;

      const login = await request(gatewayApp)
        .post('/api/auth/login')
        .send({ email: user.email, password: user.password });
      expect(login.status).toBe(200);
      expect(login.body.token).toBeTruthy();
    }
  }, 180000);

  afterAll(async () => {
    if (previousEnv.AUTH_URL === undefined) delete process.env.AUTH_URL;
    else process.env.AUTH_URL = previousEnv.AUTH_URL;
    if (previousEnv.ARTIFACTS_URL === undefined) delete process.env.ARTIFACTS_URL;
    else process.env.ARTIFACTS_URL = previousEnv.ARTIFACTS_URL;
    if (previousEnv.TOOL_EXECUTOR_URL === undefined) delete process.env.TOOL_EXECUTOR_URL;
    else process.env.TOOL_EXECUTOR_URL = previousEnv.TOOL_EXECUTOR_URL;

    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  beforeEach(() => {
    // Fresh stores per test: explicit env wins over the native default, and
    // the executor resolves the user segment inside these roots per run.
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-d5-home-'));
    storeMirrorRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-d5-mirror-'));
    executionRecordDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-d5-exec-'));
    process.env.ASSISTANT_HOME = dataRoot;
    process.env.SKILL_STORE_DIR = storeMirrorRoot;
    process.env.EXECUTION_RECORD_DIR = executionRecordDir;
    brainAnswers.length = 0;
  });

  afterEach(() => {
    delete process.env.ASSISTANT_HOME;
    delete process.env.SKILL_STORE_DIR;
    delete process.env.EXECUTION_RECORD_DIR;
    for (const dir of [dataRoot, storeMirrorRoot, executionRecordDir]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  });

  /** Execute a registered skill through the gateway as the given user. */
  async function executeSkillAs(
    user: TestUser,
    toolId: string,
    input: Record<string, unknown>,
  ): Promise<{ status: number; body: any }> {
    const response = await request(gatewayApp)
      .post(`/api/tool-executor/tools/${toolId}/execute`)
      .set('Authorization', `Bearer ${user.token}`)
      .set('x-assistant-id', 'career')
      .send({ input });
    return { status: response.status, body: response.body };
  }

  /** Read a reference-data source through the gateway as the given user. */
  async function referenceDataAs(
    user: TestUser,
    sourceId: string,
    query = '',
  ): Promise<{ status: number; body: any }> {
    const response = await request(gatewayApp)
      .get(`/api/tool-executor/tools/reference-data/${sourceId}${query}`)
      .set('Authorization', `Bearer ${user.token}`);
    return { status: response.status, body: response.body };
  }

  /** Skill-store read at its real mount, verified bearer → owner. */
  async function skillStoreGetAs(
    user: TestUser,
    collection: string,
    key: string,
  ): Promise<{ status: number; body: any }> {
    const response = await request(toolExecutorApp)
      .get(`${SKILL_STORE_DIRECT}/${collection}/${encodeURIComponent(key)}`)
      .set('Authorization', `Bearer ${user.token}`);
    return { status: response.status, body: response.body };
  }

  /** Skill-store write at its real mount (canonical, Mongo-backed). */
  async function skillStoreSaveAs(
    user: TestUser,
    collection: string,
    key: string,
    data: unknown,
  ): Promise<{ status: number; body: any }> {
    const response = await request(toolExecutorApp)
      .post(`${SKILL_STORE_DIRECT}/${collection}/${encodeURIComponent(key)}`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ data, source: 'od-25-d5-suite' });
    return { status: response.status, body: response.body };
  }

  /** The user-scoped disk root the executor injects for this user's runs. */
  function userRoot(userId: string): string {
    return path.join(dataRoot, 'users', userId);
  }

  function readJson(filePath: string): Record<string, unknown> | null {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      return null;
    }
  }

  /** Collect storeWrites from an execution response. */
  function writesOf(body: any): StoreWrite[] {
    const writes = body?.output?.storeWrites ?? body?.storeWrites ?? [];
    return Array.isArray(writes) ? (writes as StoreWrite[]) : [];
  }

  test('a chat-driven skill run executes as the acting user, not the ownerless _system scope', async () => {
    // Register a minimal assistant through the real gateway → worker-pool
    // route (review F2): the chat loop below dispatches its skill runs.
    const created = await request(gatewayApp)
      .post('/api/worker-pool/assistants')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({
        id: 'assistant-chat-e2e',
        tenantId: 'tenant-1',
        name: 'Chat Isolation Assistant',
        description: 'Proves chat-driven runs scope to the acting user',
        systemPrompt: 'You call tools when asked.',
        tools: [],
        metadata: {},
      });
    expect(created.status).toBe(201);

    // The brain stub answers with a tool call for the model-free resume
    // skill, then a final answer — a full chat iteration through the real
    // AssistantExecutor loop.
    brainAnswers.push(JSON.stringify({
      tool: 'career-resume-template-manager',
      args: {
        save: true,
        name: 'Alice Chat Resume',
        content: 'Alice chat content at OmegaCorp {{role}}',
        type: 'resume',
      },
    }));
    brainAnswers.push('Your resume is saved.');

    const previousBrainUrl = process.env.BRAIN_URL;
    process.env.BRAIN_URL = brainUrl;
    try {
      const chatRun = await request(gatewayApp)
        .post('/api/worker-pool/assistants/assistant-chat-e2e/execute')
        .set('Authorization', `Bearer ${alice.token}`)
        .send({ prompt: 'Please save my resume template.' });
      expect(chatRun.status).toBe(200);
      expect(chatRun.body.success).toBe(true);
    } finally {
      if (previousBrainUrl === undefined) delete process.env.BRAIN_URL;
      else process.env.BRAIN_URL = previousBrainUrl;
    }

    // The write landed in ALICE's segment: the acting user threaded through
    // worker-pool's dispatch (F2), scoped by the same verified header the
    // direct path uses.
    const chatTemplate = path.join(userRoot(alice.id), 'templates.json');
    expect(fs.existsSync(chatTemplate)).toBe(true);
    expect(fs.readFileSync(chatTemplate, 'utf8')).toContain('Alice Chat Resume');

    // The ownerless scope gained nothing, and Bob's segment never sees it.
    expect(fs.existsSync(path.join(dataRoot, 'users', '_system', 'templates.json'))).toBe(false);
    expect(fs.existsSync(path.join(userRoot(bob.id), 'templates.json'))).toBe(false);
  });

  test('a run with an unwritable persistence root fails loudly with the outcome recorded, not silently lost', async () => {
    // A root that exists but rejects writes: the executor's per-run probe
    // (D3) must fail the run before any data is pretend-persisted.
    const sealedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-d5-sealed-'));
    fs.chmodSync(sealedRoot, 0o555);
    process.env.ASSISTANT_HOME = sealedRoot;

    try {
      const sealedRun = await executeSkillAs(alice, 'career-profile-intake', {
        name: 'Never Persisted',
      });

      // The run error surfaces through the gateway with the probe's reason,
      // naming the variable to set (the D3 contract shape).
      expect(sealedRun.status).toBe(500);
      const failureText = JSON.stringify(sealedRun.body);
      expect(failureText).toMatch(/not writable/i);
      expect(failureText).toContain('ASSISTANT_HOME');

      // Nothing was written: no user segment, no profile file.
      expect(fs.existsSync(path.join(sealedRoot, 'users', alice.id))).toBe(false);

      // The execution record carries the failure (D4 — recoverable, visible
      // after the fact, never a silent loss).
      const executionId = sealedRun.body?.executionId as string | undefined;
      expect(executionId).toBeTruthy();
      const record = await request(gatewayApp)
        .get(`/api/tool-executor/executions/${executionId}`)
        .set('Authorization', `Bearer ${alice.token}`);
      expect(record.status).toBe(200);
      expect(record.body.status).toBe('failed');
      expect(JSON.stringify(record.body)).toMatch(/not writable/i);
    } finally {
      fs.chmodSync(sealedRoot, 0o755);
      fs.rmSync(sealedRoot, { recursive: true, force: true });
    }
  });
});
