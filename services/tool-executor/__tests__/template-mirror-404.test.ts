/**
 * Template mirror 404 + false success (live-repro regression, OD-25 D4/D5).
 *
 * The bug this file pins down: with `TOOL_EXECUTOR_URL` unset the runtime's
 * mirror base fell back to `${ARTIFACTS_URL}/api/skill-store` — a route no
 * service mounts — so every template save mirrored to a 404, the executor's
 * write log recorded `ok:false`, and the skill payload still claimed
 * `success: true` with a "Template Saved" card. The templates then never
 * reached the Mongo-backed store the reference pickers read.
 *
 * Four regressions:
 *  1. save through the REAL executor with the mirror 404-ing -> the output
 *     reports the failure (no false success, no success card);
 *  2. save through the REAL executor with a healthy mirror -> the mirror hits
 *     a route that exists, is create-or-update, and the picker read path
 *     (reference-data) returns the saved template;
 *  3. a load after a mirror 404 must not wipe the local record (repair
 *     treats "remote missing" as unknown, not as "remote wins");
 *  4. the mirror base resolves to the executor's own listener when
 *     `TOOL_EXECUTOR_URL` is unset, never to the artifacts service.
 *
 * Level: real save -> mirror -> read path. See task todo_Kfk4qwbQ.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import express, { Application } from 'express';
import request from 'supertest';

import { ToolExecutor } from '../src/services/ToolExecutor';
import { RESUME_TEMPLATE_MANAGER } from '../src/assistants/career';
import skillStoreRouter from '../src/routes/skill-store';
import toolsRouter from '../src/routes/tools';
import type { Tool } from '../src/types';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const runtime = require('../src/adk/shared/stage7-runtime.js');

function tmpDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `tmpl-mirror-${label}-`));
}

interface Capture {
  url: string;
  init?: { method?: string };
}

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'ASSISTANT_HOME',
  'SKILL_STORE_DIR',
  'STAGE7_SANDBOX_DIR',
  'ARTIFACTS_URL',
  'TOOL_EXECUTOR_URL',
  'STAGE7_SKILL_STORE_URL',
  'JWT_SECRET',
  'AUTH_URL',
  'TOOL_EXECUTOR_SERVICE_API_KEY',
  'PORT',
];

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

/** Set up the runtime env the way a real executor child receives it. */
function withRuntimeEnv(overrides: Record<string, string | undefined>): void {
  process.env.ASSISTANT_HOME = tmpDir('home');
  process.env.SKILL_STORE_DIR = tmpDir('store');
  process.env.STAGE7_SANDBOX_DIR = tmpDir('sandbox');
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/**
 * The runtime reads `STAGE7_GLOBAL_STORE_DIR` once at module load; jest's
 * setup file points it at a per-test-file tmp dir before that, so read the
 * same value from the env instead of assuming the native default.
 */
function globalStoreDir(): string {
  return process.env.STAGE7_GLOBAL_STORE_DIR || '/tmp/stage7-store';
}

function templateManagerInput(): Record<string, unknown> {
  return {
    action: 'save',
    profileId: 'default',
    name: 'maya-chen-resume.md',
    type: 'resume',
    content: '# Maya Chen\n\nBackend engineer with 8 years of experience.',
    variables: ['full_name', 'title'],
    tags: ['backend'],
  };
}

function awaitWriteLogEntry(key: string, ok: boolean, timeoutMs = 10000): Promise<void> {
  const sidecar = path.join(process.env.STAGE7_SANDBOX_DIR || '', '.stage7-store-writes.json');
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (Date.now() > deadline) {
        reject(new Error(`write-log entry key=${key} ok=${ok} never settled`));
        return;
      }
      let settled: boolean;
      try {
        const entries = JSON.parse(fs.readFileSync(sidecar, 'utf-8')) as Array<{ key: string; ok?: boolean }>;
        settled = entries.some((entry) => entry.key === key && entry.ok === ok);
      } catch {
        settled = false;
      }
      if (settled) {
        resolve();
        return;
      }
      setTimeout(poll, 50);
    };
    poll();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listen(app: Application): Promise<{ server: http.Server; base: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number };
      resolve({ server, base: `http://127.0.0.1:${address.port}` });
    });
  });
}

/** A mirror target with no routes at all: every request 404s, like the misdirected base did. */
function buildNotFoundApp(): Application {
  return express();
}

/**
 * The healthy stack, all on one port: the real skill-store and tools routers
 * plus a stand-in for the artifacts documents API (the skill-store route
 * persists through it). This is the full save -> mirror -> picker-read path
 * from the reproduction, with Mongo swapped for an in-memory map.
 */
function buildFakeStack(): { app: Application } {
  const app = express();
  app.use(express.json());
  const documents = new Map<string, Record<string, unknown>>();

  app.post('/api/artifacts/documents', (req, res) => {
    const body = req.body || {};
    if (!body.id) {
      res.status(400).json({ success: false, error: 'id is required' });
      return;
    }
    documents.set(String(body.id), body);
    res.status(201).json({ success: true, id: body.id });
  });
  app.get('/api/artifacts/documents/:id', (req, res) => {
    const doc = documents.get(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false, error: 'Document not found' });
      return;
    }
    res.json({ success: true, ...doc });
  });
  app.put('/api/artifacts/documents/:id', (req, res) => {
    const doc = documents.get(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false, error: 'Document not found' });
      return;
    }
    doc.data = { ...((doc.data as Record<string, unknown>) || {}), ...((req.body || {}).data || {}) };
    res.json({ success: true, ...doc });
  });
  app.post('/api/artifacts/documents/search', (req, res) => {
    const query = req.body || {};
    const docs = [...documents.values()].filter((doc) => !query.collection || doc.collection === query.collection);
    res.json({ success: true, documents: docs });
  });

  app.use('/api/skill-store', skillStoreRouter);
  app.use('/api/tool-executor', toolsRouter);
  return { app };
}

describe('template save -> mirror -> read (live-repro regressions)', () => {
  describe('mirror returns 404', () => {
    it('the executor output reports the write failure instead of claiming success', async () => {
      const { server, base } = await listen(buildNotFoundApp());
      withRuntimeEnv({ TOOL_EXECUTOR_URL: base });
      try {
        const executor = new ToolExecutor(new Map<string, Tool>([[RESUME_TEMPLATE_MANAGER.id, RESUME_TEMPLATE_MANAGER]]));
        const execution = await executor.execute(RESUME_TEMPLATE_MANAGER, templateManagerInput());

        const output = execution.output as { output?: string };
        expect(typeof output.output).toBe('string');
        const payload = JSON.parse(output.output as string);

        // The false success under regression: success must flip, the failure
        // must be named, and the success card must be replaced.
        expect(payload.success).toBe(false);
        expect(String(payload.error)).toContain('remote mirror failed with status 404');
        expect(payload.present?.[0]?.title).not.toBe('Template Saved');
        expect(payload.present?.[0]?.title).toBe('Save did not complete');
        expect(payload.emittedEvents).toEqual([]);

        const writes =
          (execution.output as { storeWrites?: Array<{ key: string; ok: boolean; error?: string }> }).storeWrites || [];
        const templateWrite = writes.find((write) => write.key === 'templates');
        expect(templateWrite?.ok).toBe(false);
        expect(String(templateWrite?.error)).toContain('remote mirror failed with status 404');
        expect(String(execution.error)).toContain('store write failed');
      } finally {
        server.close();
      }
    }, 30000);

    it('a load after the 404 keeps the local record (repair must not treat remote-404 as remote-wins)', async () => {
      withRuntimeEnv({ TOOL_EXECUTOR_URL: 'http://127.0.0.1:1' });
      const records = [
        {
          id: 'maya-chen-resume-md',
          kind: 'resume',
          name: 'maya-chen-resume.md',
          content: '# Maya Chen',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          version: 1,
        },
      ];
      const ctx = runtime.createRuntimeContext({ userId: 'user-repair' });
      try {
        ctx.store.save('templates', records);
        await awaitWriteLogEntry('templates', false);

        const file = path.join(
          globalStoreDir(),
          'users',
          'user-repair',
          'templates.json',
        );
        expect(fs.existsSync(file)).toBe(true);

        const loaded = ctx.store.load('templates', []);
        expect(Array.isArray(loaded)).toBe(true);
        expect(loaded).toHaveLength(1);
        expect((loaded as Array<{ id: string }>)[0].id).toBe('maya-chen-resume-md');

        // Give the fire-and-forget repair on load its chance to run, then
        // re-read: the local record must still be there.
        await sleep(150);
        const onDisk = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(Array.isArray(onDisk)).toBe(true);
        expect(onDisk).toHaveLength(1);
        expect(onDisk[0].id).toBe('maya-chen-resume-md');

        const reloaded = ctx.store.load('templates', []);
        expect(Array.isArray(reloaded)).toBe(true);
        expect(reloaded).toHaveLength(1);
      } finally {
        ctx.dispose?.();
      }
    });
  });

  describe('healthy mirror (route exists, create-or-update)', () => {
    it('the mirror hits the skill-store route, is create-or-update, and the picker read path returns the template', async () => {
      const { app } = buildFakeStack();
      const { server, base } = await listen(app);
      withRuntimeEnv({ TOOL_EXECUTOR_URL: base, ARTIFACTS_URL: base });
      try {
        // 1. Save through the real executor with an owning user context —
        //    the same shape the reproduce-first pass proved healthy.
        const executor = new ToolExecutor(new Map<string, Tool>([[RESUME_TEMPLATE_MANAGER.id, RESUME_TEMPLATE_MANAGER]]));
        const execution = await executor.execute(RESUME_TEMPLATE_MANAGER, templateManagerInput(), {
          context: { userId: 'user-1' },
        });
        const payload = JSON.parse((execution.output as { output?: string }).output as string);
        expect(payload.success).toBe(true);
        expect(payload.present?.[0]?.title).toContain('Template Saved');
        const writes =
          (execution.output as { storeWrites?: Array<{ key: string; ok: boolean }> }).storeWrites || [];
        const templateWrite = writes.find((write) => write.key === 'templates');
        expect(templateWrite?.ok).toBe(true);

        // 2. Replaying the same mirror POST is create-or-update, not a
        //    409/404 — this is the exact request the 404 fell on.
        await request(app)
          .post('/api/skill-store/assistant/templates')
          .set('x-stage7-user-id', 'user-1')
          .send({
            data: [
              {
                id: 'maya-chen-resume-md',
                kind: 'resume',
                name: 'maya-chen-resume.md',
                content: '# Maya Chen',
                version: 2,
              },
            ],
          })
          .expect(201);

        // 3. The reference picker's read path (loadSkillStoreRecord through
        //    the documents API) returns the saved template.
        const response = await request(app)
          .get('/api/tool-executor/tools/reference-data/career-resume-template-manager')
          .set('x-stage7-user-id', 'user-1')
          .expect(200);
        const listings = response.body?.data?.listings || [];
        const maya = listings.find((listing: { value: string }) => listing.value === 'maya-chen-resume-md');
        expect(maya).toBeDefined();
        expect(maya.label).toBe('maya-chen-resume.md');
        expect(maya.type).toBe('resume');
      } finally {
        server.close();
      }
    }, 30000);
  });

  describe('mirror base resolution', () => {
    it('without TOOL_EXECUTOR_URL the mirror targets the executor listener on PORT, never the artifacts service', async () => {
      withRuntimeEnv({
        ARTIFACTS_URL: 'http://artifacts:4200',
        PORT: '3577',
      });
      const captures: Capture[] = [];
      const originalFetch = global.fetch;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      global.fetch = (async (url: any, init?: any) => {
        captures.push({ url: String(url), init });
        return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({}), body: null };
      }) as typeof fetch;
      try {
        const ctx = runtime.createRuntimeContext({ userId: 'user-base' });
        ctx.store.save('baseprobe', [
          { id: 'probe-1', name: 'probe-1', createdAt: new Date().toISOString(), version: 1 },
        ]);
        await awaitWriteLogEntry('baseprobe', false);
        ctx.dispose?.();
      } finally {
        global.fetch = originalFetch;
      }
      expect(captures.length).toBeGreaterThan(0);
      const mirrorUrl = captures.map((capture) => capture.url).find((url) => url.includes('/assistant/baseprobe'));
      expect(mirrorUrl).toBe('http://127.0.0.1:3577/api/skill-store/assistant/baseprobe');
      expect(mirrorUrl).not.toContain('artifacts:4200');
    });

    it('with TOOL_EXECUTOR_URL the mirror targets TOOL_EXECUTOR_URL + /api/skill-store', async () => {
      withRuntimeEnv({ TOOL_EXECUTOR_URL: 'http://executor:3500' });
      const captures: Capture[] = [];
      const originalFetch = global.fetch;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      global.fetch = (async (url: any, init?: any) => {
        captures.push({ url: String(url), init });
        return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({}), body: null };
      }) as typeof fetch;
      try {
        const ctx = runtime.createRuntimeContext({ userId: 'user-base2' });
        ctx.store.save('baseprobe2', [
          { id: 'probe-2', name: 'probe-2', createdAt: new Date().toISOString(), version: 1 },
        ]);
        await awaitWriteLogEntry('baseprobe2', false);
        ctx.dispose?.();
      } finally {
        global.fetch = originalFetch;
      }
      expect(captures.length).toBeGreaterThan(0);
      const mirrorUrl = captures.map((capture) => capture.url).find((url) => url.includes('/assistant/baseprobe2'));
      expect(mirrorUrl).toBe('http://executor:3500/api/skill-store/assistant/baseprobe2');
    });
  });
});
