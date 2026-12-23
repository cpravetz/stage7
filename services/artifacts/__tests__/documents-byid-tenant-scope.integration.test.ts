import { MongoClient } from 'mongodb';
import { MongoStore } from '../src/services/MongoStore';

/**
 * OD-54 rework F1: two tenants, one document id, real Mongo — a by-id
 * read/delete scoped to one tenant must never touch the other's document.
 *
 * The defect this pins: `idQuery` adds the tenant filter only when a tenant
 * is passed, and `documentTenant` never read the query string — so the
 * headerless service-to-service call shape `GET|DELETE /documents/:id
 * ?tenantId=<t>` was silently unscoped and matched across tenants.
 *
 * Gated like the other Mongo integration suites: `MONGO_INTEGRATION_TESTS=1`
 * with a disposable `stage7_agentic_parity_*` database (the local-dev and
 * snapshot environments both run mongod; CI does not).
 *
 * Note on ids: the production settings doc id `haux/connection` fails the
 * delete path's vector-id pattern (a slash is rejected there), so this suite
 * uses the pattern-valid shape `haux.connection` and drives the store
 * directly — the deleteOne filter's tenant scoping is the code under test,
 * identical for both id shapes.
 */

const integrationEnabled = process.env.MONGO_INTEGRATION_TESTS === '1';
const integrationUri = process.env.MONGO_URI;
const integrationDb = process.env.MONGO_DB;
const describeMongo = integrationEnabled ? describe : describe.skip;

describeMongo('documents by-id tenant scoping (OD-54 F1, integration)', () => {
  let store: MongoStore | undefined;
  let client: MongoClient | undefined;

  beforeAll(async () => {
    if (!integrationUri || !integrationDb) {
      throw new Error('Mongo integration requires MONGO_URI and MONGO_DB');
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
    if (client && integrationDb) {
      await client.db(integrationDb).dropDatabase();
    }
    await client?.close();
    await store?.disconnect();
  });

  it('a tenant-scoped by-id read never returns another tenant’s document', async () => {
    const svc = store!;
    await svc.createDocument({
      id: 'haux.connection',
      tenantId: 'tenant-a',
      collection: 'settings',
      data: { connectionId: 'conn_a', hookUrl: 'https://a.example/hooks' },
    });
    await svc.createDocument({
      id: 'haux.connection',
      tenantId: 'tenant-b',
      collection: 'settings',
      data: { connectionId: 'conn_b', hookUrl: 'https://b.example/hooks' },
    });

    const readA = await svc.getDocument('haux.connection', undefined, 'tenant-a');
    expect(readA?.data).toEqual({ connectionId: 'conn_a', hookUrl: 'https://a.example/hooks' });

    const readB = await svc.getDocument('haux.connection', undefined, 'tenant-b');
    expect(readB?.data).toEqual({ connectionId: 'conn_b', hookUrl: 'https://b.example/hooks' });

    // The old defect: an unscoped by-id read matched whichever tenant's row
    // Mongo returned first. A scoped read of a tenant with no document is
    // empty — never another tenant's row.
    const readC = await svc.getDocument('haux.connection', undefined, 'tenant-c');
    expect(readC).toBeUndefined();
  });

  it('a tenant-scoped by-id delete removes only that tenant’s document', async () => {
    const svc = store!;

    const removedA = await svc.deleteDocument('haux.connection', undefined, 'tenant-a');
    expect(removedA).toBe(true);

    // B's document survives A's scoped delete.
    const readB = await svc.getDocument('haux.connection', undefined, 'tenant-b');
    expect(readB?.data).toEqual({ connectionId: 'conn_b', hookUrl: 'https://b.example/hooks' });

    const removedB = await svc.deleteDocument('haux.connection', undefined, 'tenant-b');
    expect(removedB).toBe(true);
    expect(await svc.getDocument('haux.connection', undefined, 'tenant-b')).toBeUndefined();
  });
});
