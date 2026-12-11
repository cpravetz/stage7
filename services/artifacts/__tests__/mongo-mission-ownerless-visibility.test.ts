/**
 * Owner-scoped mission reads tolerate ownerless records (regression).
 *
 * Mission-state writes run from the mission runner — a service caller without
 * identity headers — and the orchestrator's full-replace interruption write
 * has historically dropped the createdBy field. f8c1331's ownership scoping
 * then made every such mission invisible to the user who launched it:
 * temporal's assertMissionInScope asked artifacts missionOwnedBy, the strict
 * createdBy filter missed, and opening the mission answered 404.
 *
 * The contract under test: within the caller's tenant, an owner-scoped read
 * returns the caller's own missions plus the tenant's unattributed ones.
 * Attribution by another user stays filtered, and the tenant remains the
 * isolation boundary. Live Mongo per tests/setup.ts; a throwaway database
 * scopes the store and is dropped afterwards.
 */

import { MongoClient } from 'mongodb';
import { MongoStore } from '../src/services/MongoStore';
import type { MissionState } from '../src/types';

const dbName = `stage7_mission_ownerless_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

function mission(overrides: Partial<MissionState> & { missionId: string }): MissionState {
  return {
    tenantId: 'tenant-1',
    assistantId: 'career',
    status: 'running',
    currentStep: 1,
    totalSteps: 3,
    history: [],
    input: {},
    startedAt: new Date('2026-12-11T00:00:00Z'),
    ...overrides,
  } as MissionState;
}

describe('MongoStore owner-scoped mission reads (ownerless visibility)', () => {
  let store: MongoStore;

  beforeAll(async () => {
    process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost:27017';
    process.env.MONGO_DB = dbName;
    store = new MongoStore();
    await store.connect();
    await store.saveMissionState(mission({ missionId: 'owned-by-alice', createdBy: 'user-alice' }));
    await store.saveMissionState(mission({ missionId: 'owned-by-bob', createdBy: 'user-bob' }));
    // The service-write shape this suite guards: no createdBy field at all.
    await store.saveMissionState(mission({ missionId: 'ownerless' }));
    await store.saveMissionState(mission({ missionId: 'foreign-ownerless', tenantId: 'tenant-2' }));
    await store.saveMissionState(mission({ missionId: 'foreign-owned', tenantId: 'tenant-2', createdBy: 'user-alice' }));
  });

  afterAll(async () => {
    await store.disconnect();
    const client = new MongoClient(process.env.MONGO_URI || 'mongodb://localhost:27017', {
      serverSelectionTimeoutMS: 2_000,
    });
    try {
      await client.connect();
      await client.db(dbName).dropDatabase();
    } finally {
      await client.close();
    }
  });

  it("finds the caller's own and the tenant's ownerless missions, not another user's", async () => {
    expect(await store.getMissionState('owned-by-alice', 'tenant-1', 'user-alice')).toMatchObject({ missionId: 'owned-by-alice' });
    expect(await store.getMissionState('ownerless', 'tenant-1', 'user-alice')).toMatchObject({ missionId: 'ownerless' });
    expect(await store.getMissionState('owned-by-bob', 'tenant-1', 'user-alice')).toBeUndefined();
  });

  it('keeps foreign-tenant missions hidden even when ownerless', async () => {
    expect(await store.getMissionState('foreign-ownerless', 'tenant-1', 'user-alice')).toBeUndefined();
    expect(await store.getMissionState('foreign-owned', 'tenant-1', 'user-alice')).toBeUndefined();
  });

  it("admits the caller's own and ownerless missions to missionOwnedBy", async () => {
    expect(await store.missionOwnedBy('owned-by-alice', 'tenant-1', 'user-alice')).toBe(true);
    expect(await store.missionOwnedBy('ownerless', 'tenant-1', 'user-alice')).toBe(true);
    expect(await store.missionOwnedBy('owned-by-bob', 'tenant-1', 'user-alice')).toBe(false);
    expect(await store.missionOwnedBy('foreign-ownerless', 'tenant-1', 'user-alice')).toBe(false);
    expect(await store.missionOwnedBy('foreign-owned', 'tenant-1', 'user-alice')).toBe(false);
  });

  it("lists the caller's own plus the tenant's ownerless missions", async () => {
    const ids = (await store.listMissionStates('tenant-1', 'user-alice')).map((m) => m.missionId).sort();
    expect(ids).toEqual(['owned-by-alice', 'ownerless']);
  });

  it('keeps the unscoped (service) read seeing the whole deployment', async () => {
    const ids = (await store.listMissionStates()).map((m) => m.missionId).sort();
    expect(ids).toEqual(['foreign-owned', 'foreign-ownerless', 'owned-by-alice', 'owned-by-bob', 'ownerless']);
  });
});
