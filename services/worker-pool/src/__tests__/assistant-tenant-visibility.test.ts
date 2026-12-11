import express from 'express';
import request from 'supertest';
import assistantRouter from '../routes/assistants';
import { assistantLoader, assistantExecutor, knowledgeService, persistence } from '../utils/sharedInstance';
import { loadAssistantCatalog } from '../data/assistantCatalog';
import type { AssistantDefinition, StoredKnowledgeEntry } from '@stage7/shared';

/**
 * Regression coverage for the f8c1331 tenant-visibility mismatch.
 *
 * f8c1331 scoped assistant and knowledge reads to the caller's tenant while
 * the seeded catalog and boot-synced knowledge are stamped with the shared
 * 'system' tenant, and real users hold tokens for 'tenant-1'. The scoped
 * loaders then filtered every seeded record out — a 200 with an empty list.
 *
 * The composition CI missed before this suite: an authenticated caller scoped
 * to 'tenant-1' (the tenant a real login issues, and the value the gateway
 * stamps onto x-stage7-tenant-id after verifying the token) reading records
 * stamped 'system'. These headers are exactly those gateway-stamped values.
 */

jest.mock('../utils/sharedInstance', () => {
  /* eslint-disable @typescript-eslint/no-require-imports -- jest hoists this factory above the file's imports, so in-factory requires are the only safe way to build the doubles */
  const { createTestArtifactsService } = require('./testArtifactsService');
  const { AssistantLoader } = require('../services/AssistantLoader');
  const { KnowledgeService } = require('../services/KnowledgeService');
  const { AssistantExecutor } = require('../services/AssistantExecutor');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const persistence = createTestArtifactsService();
  const knowledgeService = new KnowledgeService(persistence);
  const assistantLoader = new AssistantLoader(persistence);
  const assistantExecutor = new AssistantExecutor(knowledgeService, assistantLoader);
  return { assistantLoader, assistantExecutor, knowledgeService, persistence };
});

const TENANT_ONE = 'tenant-1';
// What the gateway stamps after verifying a real tenant-1 login token.
const gatewayHeaders = {
  'x-stage7-tenant-id': TENANT_ONE,
  'x-stage7-user-id': 'usr_admin_1',
};

function foreignAssistant(id: string, tenantId: string): AssistantDefinition {
  return {
    id,
    tenantId,
    name: `Foreign ${id}`,
    description: 'Belongs to another tenant',
    systemPrompt: 'You are a helpful assistant.',
    tools: [],
    metadata: {},
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

const app = express();
app.use(express.json());
app.use('/api/workers', assistantRouter);

beforeAll(async () => {
  // Boot parity: the service loads the on-disk catalog through
  // loadFromPersistence, which stamps every definition with the shared
  // 'system' tenant (assistantCatalog.ts SYSTEM_TENANT). Mock the store read
  // so the real loader path runs without Mongo.
  jest.spyOn(persistence, 'listAssistants').mockResolvedValue(loadAssistantCatalog());
  jest.spyOn(persistence, 'listAssistantRuntimes').mockResolvedValue([]);
  // register/unregister persist; the in-memory double covers the loader's logic.
  jest.spyOn(persistence, 'saveAssistant').mockImplementation(async (def) => def);
  jest.spyOn(persistence, 'deleteAssistant').mockResolvedValue(undefined);
  await assistantLoader.loadFromPersistence();
});

describe('GET /assistants as a real tenant-1 user', () => {
  it('returns the full seeded system-tenant catalog, not an empty list', async () => {
    const seeded = loadAssistantCatalog();
    expect(seeded.length).toBeGreaterThan(0);
    expect(seeded.every((d) => d.tenantId === 'system')).toBe(true);

    const response = await request(app)
      .get('/api/workers/assistants')
      .set(gatewayHeaders);

    expect(response.status).toBe(200);
    expect(response.body.assistants).toHaveLength(seeded.length);
    const ids = response.body.assistants.map((a: AssistantDefinition) => a.id);
    for (const def of seeded) {
      expect(ids).toContain(def.id);
    }
  });

  it('still hides an assistant belonging to a genuinely foreign tenant', async () => {
    const foreign = foreignAssistant('foreign-only', 'tenant-2');
    await assistantLoader.register(foreign);

    const response = await request(app)
      .get('/api/workers/assistants')
      .set(gatewayHeaders);

    const ids = response.body.assistants.map((a: AssistantDefinition) => a.id);
    expect(ids).not.toContain('foreign-only');
    await assistantLoader.unregister('foreign-only');
  });

  it('serves a single seeded assistant and its execute route to tenant-1', async () => {
    const seededId = loadAssistantCatalog()[0].id;

    const getResponse = await request(app)
      .get(`/api/workers/assistants/${seededId}`)
      .set(gatewayHeaders);
    expect(getResponse.status).toBe(200);
    expect(getResponse.body.assistant.id).toBe(seededId);

    jest.spyOn(assistantExecutor, 'execute').mockResolvedValue({
      assistantId: seededId,
      success: true,
      output: 'done',
    });
    const executeResponse = await request(app)
      .post(`/api/workers/assistants/${seededId}/execute`)
      .set(gatewayHeaders)
      .send({ prompt: 'Hello' });
    expect(executeResponse.status).toBe(200);
    expect(executeResponse.body.success).toBe(true);
  });
});

describe('knowledge search as a real tenant-1 user', () => {
  const authored: StoredKnowledgeEntry = {
    id: 'k-seeded-authored',
    title: 'Seeded guidance',
    content: 'Never diagnose without data.',
    assistantId: 'analytics',
    scope: 'assistant',
    origin: 'authored',
  };

  it('returns boot-synced system-tenant knowledge to a tenant-1 caller', async () => {
    // Boot publishes authored knowledge under the assistant's tenant, which is
    // the shared system tenant (worker-pool src/index.ts syncAuthoredKnowledge).
    await knowledgeService.publish({ ...authored }, 'system');

    const results = await knowledgeService.search('diagnose', 'analytics', 10, TENANT_ONE);
    expect(results.map((r) => r.id)).toContain('k-seeded-authored');
  });

  it('keeps genuinely foreign-tenant knowledge hidden from tenant-1', async () => {
    await knowledgeService.publish(
      { ...authored, id: 'k-foreign', content: 'Tenant-2 private knowledge.' },
      'tenant-2',
    );

    const results = await knowledgeService.search('private', 'analytics', 10, TENANT_ONE);
    expect(results.map((r) => r.id)).not.toContain('k-foreign');
  });
});
