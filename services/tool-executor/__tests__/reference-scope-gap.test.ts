/**
 * Reference-picker identity/scope gap regressions (live-repro, todo_GMfB5qNe).
 *
 * The user-visible bug: a save succeeds (storeWrites ok:true) while every
 * reference-picker GET returns an empty list. On the fixed backend the
 * save -> read round-trip resolves the SAME owner (covered in
 * template-mirror-404.test.ts "healthy mirror"), so the remaining failure
 * shapes are identity/scope mismatches — and the rule this file pins is that
 * they are LOUD, never a silent empty list that reads as "no data":
 *
 *  1. save as user-1 -> picker read as user-2 returns nothing (isolation
 *     holds) and no cross-scope data leaks;
 *  2. picker read with NO owner identity warns (deployment-scope-only read);
 *  3. an owner-scoped read that comes back empty while deployment-scoped data
 *     exists for the same source warns naming the source and the owner;
 *  4. with ARTIFACTS_URL unset the store still round-trips through the local
 *     mirror, and the degradation warns once.
 *
 * Level: real route handlers (skill-store write, reference-data read) with the
 * Mongo-backed documents API swapped for an in-memory map.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import express, { Application } from 'express';
import request from 'supertest';

import logger from '../src/utils/logger';
import skillStoreRouter from '../src/routes/skill-store';
import toolsRouter from '../src/routes/tools';
import { writeSkillStoreRecord, resetArtifactsUrlWarningForTests } from '../src/services/skillStoreRecords';

function tmpDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ref-gap-${label}-`));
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
  'LOG_LEVEL',
];

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.ASSISTANT_HOME = tmpDir('home');
  process.env.SKILL_STORE_DIR = tmpDir('store');
  resetArtifactsUrlWarningForTests();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  jest.restoreAllMocks();
});

function listen(app: Application): Promise<{ server: http.Server; base: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number };
      resolve({ server, base: `http://127.0.0.1:${address.port}` });
    });
  });
}

/** Documents API stand-in: an in-memory map keyed by document id. */
function buildStack(): { app: Application; documents: Map<string, Record<string, unknown>> } {
  const app = express();
  app.use(express.json());
  const documents = new Map<string, Record<string, unknown>>();

  app.post('/api/artifacts/documents', (req, res) => {
    const body = req.body || {};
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
  app.post('/api/artifacts/documents/search', (req, res) => {
    const query = req.body || {};
    const docs = [...documents.values()].filter((doc) => !query.collection || doc.collection === query.collection);
    res.json({ success: true, documents: docs });
  });

  app.use('/api/skill-store', skillStoreRouter);
  app.use('/api/tool-executor', toolsRouter);
  return { app, documents };
}

function templateRecord(name: string): Record<string, unknown> {
  return {
    id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    kind: 'resume',
    type: 'resume',
    name,
    content: `# ${name}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    version: 1,
  };
}

describe('reference picker identity/scope gaps (loud, never silent)', () => {
  it('save as user-1 is invisible to a picker read as user-2 — isolation holds', async () => {
    const { app } = buildStack();
    const { server } = await listen(app);
    const warnSpy = jest.spyOn(logger, 'warn');
    try {
      await request(app)
        .post('/api/skill-store/assistant/templates')
        .set('x-stage7-user-id', 'user-1')
        .send({ data: [templateRecord('User One Resume')] })
        .expect(201);

      const asUser2 = await request(app)
        .get('/api/tool-executor/tools/reference-data/career-resume-template-manager')
        .set('x-stage7-user-id', 'user-2')
        .expect(200);
      expect(asUser2.body?.data?.listings).toEqual([]);
    } finally {
      server.close();
      warnSpy.mockRestore();
    }
  });

  it('a picker read with NO owner warns that only deployment-scoped data is served', async () => {
    const { app } = buildStack();
    const { server } = await listen(app);
    const warnSpy = jest.spyOn(logger, 'warn');
    try {
      await request(app)
        .post('/api/skill-store/assistant/templates')
        .set('x-stage7-user-id', 'user-1')
        .send({ data: [templateRecord('User One Resume')] })
        .expect(201);

      const anonymous = await request(app)
        .get('/api/tool-executor/tools/reference-data/career-resume-template-manager')
        .expect(200);
      expect(anonymous.body?.data?.listings).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sourceId: 'career-resume-template-manager' }),
        expect.stringContaining('without an owner identity'),
      );
    } finally {
      server.close();
      warnSpy.mockRestore();
    }
  });

  it('an owner-scoped empty read warns when deployment-scoped data exists for the source', async () => {
    const { app } = buildStack();
    const { server } = await listen(app);
    const warnSpy = jest.spyOn(logger, 'warn');
    try {
      // Deployment-scoped record: the shape an identity-less run's save lands in
      // (writeSkillStoreRecord with no owner is the host-side service path).
      await writeSkillStoreRecord({
        collection: 'assistant',
        key: 'templates',
        data: [templateRecord('Ownerless Save')],
        source: 'event-run-staging',
      });

      const asUser2 = await request(app)
        .get('/api/tool-executor/tools/reference-data/career-resume-template-manager')
        .set('x-stage7-user-id', 'user-2')
        .expect(200);
      // Isolation: the deployment record is NOT returned to the user read.
      expect(asUser2.body?.data?.listings).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sourceId: 'career-resume-template-manager', owner: 'user-2' }),
        expect.stringContaining('owner mismatch'),
      );
    } finally {
      server.close();
      warnSpy.mockRestore();
    }
  });

  it('no owner-warning fires when the user-scoped read actually has data', async () => {
    const { app } = buildStack();
    const { server } = await listen(app);
    const warnSpy = jest.spyOn(logger, 'warn');
    try {
      await request(app)
        .post('/api/skill-store/assistant/templates')
        .set('x-stage7-user-id', 'user-1')
        .send({ data: [templateRecord('User One Resume')] })
        .expect(201);

      const asUser1 = await request(app)
        .get('/api/tool-executor/tools/reference-data/career-resume-template-manager')
        .set('x-stage7-user-id', 'user-1')
        .expect(200);
      expect(asUser1.body?.data?.listings).toHaveLength(1);
      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ owner: 'user-1' }),
        expect.stringContaining('owner mismatch'),
      );
    } finally {
      server.close();
      warnSpy.mockRestore();
    }
  });

  it('with ARTIFACTS_URL unset the store round-trips through the local mirror, loudly', async () => {
    // No ARTIFACTS_URL, no executor mirror target: the skill-store route's
    // remote write is a silent-null in the old code — the mirror must still
    // serve the record back, and the degradation must be named.
    const { app } = buildStack();
    const { server } = await listen(app);
    const warnSpy = jest.spyOn(logger, 'warn');
    try {
      await request(app)
        .post('/api/skill-store/assistant/templates')
        .set('x-stage7-user-id', 'user-mirror')
        .send({ data: [templateRecord('Mirror Only')] })
        .expect(201);

      const read = await request(app)
        .get('/api/tool-executor/tools/reference-data/career-resume-template-manager')
        .set('x-stage7-user-id', 'user-mirror')
        .expect(200);
      const mirrorOnly = (read.body?.data?.listings || []).find(
        (listing: { value: string }) => listing.value === 'mirror-only',
      );
      expect(mirrorOnly).toBeDefined();

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('ARTIFACTS_URL is unset'));
      // Exactly once: the degradation is named per process, not per request.
      const unsetWarnings = warnSpy.mock.calls.filter(
        (call) => typeof call[0] === 'string' && call[0].includes('ARTIFACTS_URL is unset'),
      );
      expect(unsetWarnings).toHaveLength(1);
    } finally {
      server.close();
      warnSpy.mockRestore();
    }
  });
});
