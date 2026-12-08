/**
 * Owner-scoped persistence documents (OD-25 D2) — live-Mongo integration.
 *
 * Runs only with MONGO_INTEGRATION_TESTS=1 plus MONGO_URI and a dedicated
 * stage7_agentic_parity_* MONGO_DB (same contract as the other Mongo
 * integration suites): the assertions are about real unique-index behavior and
 * real query filtering, which the in-memory store cannot prove.
 *
 * The guarantees: a user-scoped read returns only that user's document (an id
 * replayed from another user's session finds nothing); ownerless callers keep
 * the legacy plain-id path for pre-identity data; and a user's writes are
 * visible only through their own owner scope.
 */

import { MongoClient } from 'mongodb';
import { MongoStore } from '../services/MongoStore';

const integrationEnabled = process.env.MONGO_INTEGRATION_TESTS === '1';
const integrationUri = process.env.MONGO_URI;
const integrationDb = process.env.MONGO_DB;
const describeMongo = integrationEnabled ? describe : describe.skip;

describeMongo('MongoStore owner-scoped documents (integration)', () => {
  let store: MongoStore | undefined;
  let client: MongoClient | undefined;

  beforeAll(async () => {
    if (
      !integrationUri
      || !integrationDb
      || !/^stage7_agentic_parity_[a-zA-Z0-9_]+$/.test(integrationDb)
    ) {
      throw new Error('Mongo integration requires MONGO_URI and a dedicated stage7_agentic_parity_* MONGO_DB');
    }

    client = new MongoClient(integrationUri);
    await client.connect();
    const databases = await client.db('admin').admin().listDatabases();
    if (databases.databases.some((database) => database.name === integrationDb)) {
      throw new Error(`Refusing to overwrite existing Mongo integration database ${integrationDb}`);
    }

    store = new MongoStore();
    await store.connect();
  });

  afterAll(async () => {
    await store?.disconnect();
    if (client && integrationDb) {
      await client.db(integrationDb).dropDatabase();
      await client.close();
    }
  });

  it('scopes reads to the owner: a replayed id from another user finds nothing', async () => {
    if (!store) throw new Error('Mongo integration store was not initialized');
    await store.createDocument({
      id: 'assistant:user-alice:listings',
      tenantId: 'stage7',
      userId: 'user-alice',
      collection: 'assistant',
      data: { listings: [{ id: 'job_1' }] },
    });

    const alice = await store.getDocument('assistant:user-alice:listings', 'user-alice');
    expect(alice?.userId).toBe('user-alice');

    // Bob guessing (or replaying) alice's document id gets nothing.
    expect(await store.getDocument('assistant:user-alice:listings', 'user-bob')).toBeUndefined();
    // And the collection query for bob never returns alice's document either.
    const bobQuery = await store.queryDocuments({ collection: 'assistant', userId: 'user-bob' });
    expect(bobQuery.documents).toHaveLength(0);
  });

  it('keeps the ownerless plain-id path for legacy (pre-identity) documents', async () => {
    if (!store) throw new Error('Mongo integration store was not initialized');
    await store.createDocument({
      id: 'assistant:listings',
      tenantId: 'stage7',
      collection: 'assistant',
      data: { legacy: true },
    });

    const legacy = await store.getDocument('assistant:listings');
    expect(legacy?.data).toEqual({ legacy: true });
    // A user-scoped read can still not see ownerless documents.
    expect(await store.getDocument('assistant:listings', 'user-alice')).toBeUndefined();
  });

  it('filters collection queries by owner and updates never move ownership', async () => {
    if (!store) throw new Error('Mongo integration store was not initialized');
    await store.createDocument({
      id: 'assistant:user-bob:profiles',
      tenantId: 'stage7',
      userId: 'user-bob',
      collection: 'assistant',
      data: { id: 'default' },
    });
    await store.createDocument({
      id: 'assistant:user-alice:profiles',
      tenantId: 'stage7',
      userId: 'user-alice',
      collection: 'assistant',
      data: { id: 'default' },
    });

    const bobOnly = await store.queryDocuments({ collection: 'assistant', userId: 'user-bob' });
    expect(bobOnly.documents.map((d) => d.userId)).toEqual(['user-bob']);

    const updated = await store.updateDocument('assistant:user-bob:profiles', { data: { id: 'default', v: 2 } }, 'user-bob');
    expect(updated?.data).toEqual({ id: 'default', v: 2 });
    expect(updated?.userId).toBe('user-bob');

    // An update attempted under another owner's scope does not find (or touch) it.
    expect(await store.updateDocument('assistant:user-bob:profiles', { data: { id: 'hacked' } }, 'user-alice')).toBeUndefined();
    expect((await store.getDocument('assistant:user-bob:profiles', 'user-bob'))?.data).toEqual({ id: 'default', v: 2 });
  });

  it('deletes only within the caller\'s owner scope', async () => {
    if (!store) throw new Error('Mongo integration store was not initialized');
    await store.createDocument({
      id: 'assistant:user-carol:templates',
      tenantId: 'stage7',
      userId: 'user-carol',
      collection: 'assistant',
      data: { ok: true },
    });

    expect(await store.deleteDocument('assistant:user-carol:templates', 'user-dave')).toBe(false);
    expect(await store.getDocument('assistant:user-carol:templates', 'user-carol')).toBeDefined();
    expect(await store.deleteDocument('assistant:user-carol:templates', 'user-carol')).toBe(true);
    expect(await store.getDocument('assistant:user-carol:templates', 'user-carol')).toBeUndefined();
  });

  it('scopes reads and queries to the tenant: a document id shared across tenants resolves per tenant', async () => {
    if (!store) throw new Error('Mongo integration store was not initialized');
    // The same id exists once per tenant — the compound key admits both.
    await store.createDocument({
      id: 'settings/config',
      tenantId: 'tenant-a',
      collection: 'settings',
      data: { tenant: 'A' },
    });
    await store.createDocument({
      id: 'settings/config',
      tenantId: 'tenant-b',
      collection: 'settings',
      data: { tenant: 'B' },
    });

    expect((await store.getDocument('settings/config', undefined, 'tenant-a'))?.data).toEqual({ tenant: 'A' });
    expect((await store.getDocument('settings/config', undefined, 'tenant-b'))?.data).toEqual({ tenant: 'B' });
    // A tenant-scoped caller that names neither tenant cannot read the other's copy.
    expect(await store.getDocument('settings/config', undefined, 'tenant-c')).toBeUndefined();

    const tenantA = await store.queryDocuments({ collection: 'settings', tenantId: 'tenant-a' });
    expect(tenantA.documents.map((d) => d.tenantId)).toEqual(['tenant-a']);
    expect(tenantA.total).toBe(1);
  });

  it('never lets one tenant update or delete another tenant\'s document by id', async () => {
    if (!store) throw new Error('Mongo integration store was not initialized');
    await store.createDocument({
      id: 'shared/one',
      tenantId: 'tenant-a',
      collection: 'shared',
      data: { owner: 'A' },
    });

    expect(await store.updateDocument('shared/one', { data: { owner: 'HACKED' } }, undefined, 'tenant-b')).toBeUndefined();
    expect(await store.deleteDocument('shared/one', undefined, 'tenant-b')).toBe(false);
    expect((await store.getDocument('shared/one', undefined, 'tenant-a'))?.data).toEqual({ owner: 'A' });
  });

  it('scopes mission reads to the tenant and creator', async () => {
    if (!store) throw new Error('Mongo integration store was not initialized');
    await store.saveMissionState({
      missionId: 'm-a',
      tenantId: 'tenant-a',
      assistantId: 'career',
      createdBy: 'user-alice',
      status: 'running',
      currentStep: 0,
      totalSteps: 1,
      history: [],
      input: {},
      startedAt: new Date(),
    } as never);

    expect(await store.missionOwnedBy('m-a', 'tenant-a', 'user-alice')).toBe(true);
    // Another user in the same tenant cannot read it, nor can another tenant.
    expect(await store.missionOwnedBy('m-a', 'tenant-a', 'user-bob')).toBe(false);
    expect(await store.missionOwnedBy('m-a', 'tenant-b', 'user-alice')).toBe(false);
    expect(await store.getMissionState('m-a', 'tenant-a', 'user-alice')).toBeDefined();
    expect(await store.getMissionState('m-a', 'tenant-a', 'user-bob')).toBeUndefined();
    expect(await store.listMissionStates('tenant-a', 'user-bob')).toHaveLength(0);
    expect(await store.listMissionStates('tenant-b', 'user-alice')).toHaveLength(0);
  });
});
