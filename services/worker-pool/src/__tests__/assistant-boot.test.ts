import type { AssistantDefinition, AssistantSurface } from '@stage7/shared';
import { AssistantLoader } from '../services/AssistantLoader';
import { KnowledgeService } from '../services/KnowledgeService';
import { createTestArtifactsService } from './testArtifactsService';
import { initializeAssistants, registerAndReconcile } from '../data/assistantBoot';
import { logger } from '../utils/logger';

/**
 * OD-51: boot contract for the assistant catalog.
 *
 * The loader must hydrate from persistence before the seed/reconcile branch —
 * otherwise every boot re-seeds from disk and clobbers operator edits (names,
 * metadata, ownerId, tool bindings, surfaces). The reconcile branch then
 * repairs declarative surfaces from the manifest (manifest wins on
 * difference, never writing `surfaces: undefined`, idempotent across boots).
 *
 * Tests run against the testArtifactsService persistence fake with an
 * in-memory assistant store that records every write, mirroring the
 * full-document replaceOne semantics of the Mongo store.
 */

/** Review surface fixture shaped like the career/songwriter manifest block. */
const reviewSurface: AssistantSurface = {
  type: 'external-embed',
  title: 'Review',
  baseUrlEnv: 'HAUX_REVIEW_BASE_URL',
  embed: { params: { embed: '1' } },
  deepLink: { param: 'engagement', value: 'eng-auto-ingress-{connectionId}' },
  popout: true,
  probe: { path: '/api/gateway/surfaces/review/health' },
  connection: 'haux',
};

function manifestDef(id: string, surfaces?: Record<string, AssistantSurface>): AssistantDefinition {
  const now = new Date('2026-01-01T00:00:00Z');
  return {
    id,
    tenantId: 'system',
    name: `${id} Coach`,
    description: `${id} assistant from the on-disk manifest`,
    systemPrompt: `You are the ${id} assistant.`,
    tools: [
      {
        name: `${id}_tool`,
        description: `Canonical ${id} tool`,
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    metadata: {},
    createdAt: now,
    updatedAt: now,
    ...(surfaces ? { surfaces } : {}),
  };
}

/** Harness-style fake: an in-memory assistant store with a write log. */
function makeFakePersistence() {
  const artifacts = createTestArtifactsService();
  const assistants = new Map<string, AssistantDefinition>();
  const saveCalls: AssistantDefinition[] = [];
  jest.spyOn(artifacts, 'listAssistants').mockImplementation(async () =>
    Array.from(assistants.values()).map((a) => ({ ...a })),
  );
  jest.spyOn(artifacts, 'saveAssistant').mockImplementation(async (def) => {
    saveCalls.push({ ...def });
    assistants.set(def.id, { ...def });
    return { ...def };
  });
  jest.spyOn(artifacts, 'listAssistantRuntimes').mockResolvedValue([]);
  return { artifacts, assistants, saveCalls };
}

function makeLoader(persistence: ReturnType<typeof makeFakePersistence>['artifacts']): AssistantLoader {
  return new AssistantLoader(persistence);
}

function makeKnowledgeService(persistence: ReturnType<typeof makeFakePersistence>['artifacts']): KnowledgeService {
  return new KnowledgeService(persistence);
}

async function boot(
  persistence: ReturnType<typeof makeFakePersistence>['artifacts'],
  catalog: AssistantDefinition[],
): Promise<AssistantLoader> {
  const loader = makeLoader(persistence);
  await initializeAssistants(loader, makeKnowledgeService(persistence), catalog);
  return loader;
}

function storedSnapshot(assistants: Map<string, AssistantDefinition>): Record<string, unknown> {
  return Object.fromEntries(
    Array.from(assistants.entries()).map(([id, def]) => [id, JSON.parse(JSON.stringify(def))]),
  );
}

describe('assistant boot (OD-51)', () => {
  let logInfo: jest.SpyInstance;

  beforeEach(() => {
    logInfo = jest.spyOn(logger, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    logInfo.mockRestore();
  });

  describe('hydration before the seed/reconcile branch', () => {
    it('takes the reconcile path when records are stored: no seeding, admin edits survive', async () => {
      const fake = makeFakePersistence();
      const stored = manifestDef('career');
      stored.name = 'Career (stored)';
      stored.ownerId = 'usr_op_1';
      stored.metadata = { category: 'career-custom' };
      fake.assistants.set(stored.id, stored);

      const catalog = [manifestDef('career')];
      await boot(fake.artifacts, catalog);

      expect(logInfo).not.toHaveBeenCalledWith(
        expect.objectContaining({ count: expect.any(Number) }),
        'Seeding assistant catalog from discovered assistant folders',
      );
      const served = fake.assistants.get('career');
      expect(served?.name).toBe('Career (stored)');
      expect(served?.ownerId).toBe('usr_op_1');
      expect(served?.metadata).toEqual({ category: 'career-custom' });
    });

    it('seeds the full catalog when the database is empty', async () => {
      const fake = makeFakePersistence();
      const catalog = [manifestDef('career'), manifestDef('songwriter', { review: reviewSurface })];

      const loader = await boot(fake.artifacts, catalog);

      expect(loader.get('career')).toBeDefined();
      expect(loader.get('songwriter')?.surfaces).toEqual({ review: reviewSurface });
      expect(logInfo).toHaveBeenCalledWith(
        expect.objectContaining({ count: 2 }),
        'Seeding assistant catalog from discovered assistant folders',
      );
    });

    it('serves a user-created assistant (no manifest folder) after a restart', async () => {
      const fake = makeFakePersistence();
      const catalog = [manifestDef('career')];

      // First boot on an empty database seeds the manifest catalog.
      const firstBootLoader = await boot(fake.artifacts, catalog);
      expect(firstBootLoader.get('career')).toBeDefined();

      // A custom assistant is created through the API (no manifest folder).
      const custom = manifestDef('custom-x');
      custom.name = 'Custom Assistant';
      await firstBootLoader.register(custom);

      // Second boot hydrates from persistence: the custom record is served.
      const secondBootLoader = await boot(fake.artifacts, catalog);
      expect(secondBootLoader.get('custom-x')?.name).toBe('Custom Assistant');
    });
  });

  describe('surfaces reconcile repair', () => {
    it('backfills surfaces onto a stored record that predates them', async () => {
      const fake = makeFakePersistence();
      fake.assistants.set('career', manifestDef('career'));

      await boot(fake.artifacts, [manifestDef('career', { review: reviewSurface })]);

      const stored = fake.assistants.get('career');
      expect(stored?.surfaces).toEqual({ review: reviewSurface });
      expect(logInfo).toHaveBeenCalledWith(
        expect.objectContaining({ assistantId: 'career' }),
        'Repaired assistant surfaces from on-disk catalog',
      );
    });

    it('manifest wins when stored surfaces differ, and only surfaces change', async () => {
      const fake = makeFakePersistence();
      const stored = manifestDef('career', {
        review: { ...reviewSurface, title: 'My Custom Tab', baseUrlEnv: 'MY_OWN_ENV' },
      });
      const before = JSON.parse(JSON.stringify(stored));
      fake.assistants.set('career', stored);

      await boot(fake.artifacts, [manifestDef('career', { review: reviewSurface })]);

      const after = fake.assistants.get('career');
      expect(after?.surfaces).toEqual({ review: reviewSurface });
      // The repair is surfaces-scoped: everything except the repaired surfaces,
      // the stamped updatedAt, and the migrateAssistant harness synthesis
      // survives unchanged.
      const stripVolatile = (def: Record<string, unknown>) => {
        const { harness: _h, surfaces: _s, updatedAt: _u, ...rest } = def;
        return rest;
      };
      expect(stripVolatile(JSON.parse(JSON.stringify(after)))).toEqual(stripVolatile(before));
    });

    it('never writes surfaces when the manifest has no block: stored surfaces preserved', async () => {
      const fake = makeFakePersistence();
      const stored = manifestDef('songwriter', { review: reviewSurface });
      const before = JSON.parse(JSON.stringify(stored));
      fake.assistants.set('songwriter', stored);

      const loader = makeLoader(fake.artifacts);
      await loader.loadFromPersistence();
      await registerAndReconcile(loader, loader.list(), [manifestDef('songwriter')]);

      const after = fake.assistants.get('songwriter');
      expect(after?.surfaces).toEqual(before.surfaces);
      // No persisted document may carry a `surfaces: undefined` own property —
      // the shallow-merge-plus-replaceOne write path would strip stored surfaces.
      for (const saved of fake.saveCalls) {
        expect(Object.prototype.hasOwnProperty.call(saved, 'surfaces') && saved.surfaces === undefined).toBe(false);
      }
      expect(logInfo).not.toHaveBeenCalledWith(
        expect.objectContaining({ assistantId: 'songwriter' }),
        'Repaired assistant surfaces from on-disk catalog',
      );
    });

    it('is idempotent: the second boot performs zero assistant writes', async () => {
      const fake = makeFakePersistence();
      const catalog = [manifestDef('career', { review: reviewSurface }), manifestDef('songwriter')];

      await boot(fake.artifacts, catalog);
      const snapshotAfterFirstBoot = storedSnapshot(fake.assistants);
      fake.saveCalls.length = 0;

      await boot(fake.artifacts, catalog);

      expect(fake.saveCalls).toHaveLength(0);
      expect(storedSnapshot(fake.assistants)).toEqual(snapshotAfterFirstBoot);
    });

    it('leaves non-selected stored records untouched when the catalog is narrowed', async () => {
      const fake = makeFakePersistence();
      const careerStored = manifestDef('career');
      careerStored.name = 'Career (stored)';
      fake.assistants.set('career', careerStored);
      fake.assistants.set('songwriter', manifestDef('songwriter', { review: reviewSurface }));
      const snapshot = storedSnapshot(fake.assistants);

      const loader = makeLoader(fake.artifacts);
      await loader.loadFromPersistence();
      // The operator narrowed the deployment to career: songwriter is excluded.
      await registerAndReconcile(loader, loader.list(), [manifestDef('career', { review: reviewSurface })]);

      expect(storedSnapshot(fake.assistants).songwriter).toEqual(snapshot.songwriter);
      const career = fake.assistants.get('career');
      expect(career?.name).toBe('Career (stored)');
      expect(career?.surfaces).toEqual({ review: reviewSurface });
    });
  });

  describe('tool-binding repair (existing contract, regression guard)', () => {
    it('restores canonical tools and preserves stored name and ownerId', async () => {
      const fake = makeFakePersistence();
      const stored = manifestDef('career');
      delete (stored as { tools?: unknown }).tools;
      stored.name = 'Career (stored)';
      stored.ownerId = 'usr_op_1';
      fake.assistants.set('career', stored);

      const loader = makeLoader(fake.artifacts);
      await loader.loadFromPersistence();
      await registerAndReconcile(loader, loader.list(), [manifestDef('career')]);

      const after = fake.assistants.get('career');
      expect(after?.tools).toHaveLength(1);
      expect(after?.tools?.[0]?.name).toBe('career_tool');
      expect(after?.name).toBe('Career (stored)');
      expect(after?.ownerId).toBe('usr_op_1');
    });
  });
});
