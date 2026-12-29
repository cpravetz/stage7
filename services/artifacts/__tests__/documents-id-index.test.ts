import { initializeIndexes } from '../src/services/mongo-store/connection';

describe('documents index for by-id lookups', () => {
  function fakeCollection() {
    return {
      dropIndex: jest.fn().mockResolvedValue(undefined),
      createIndex: jest.fn().mockResolvedValue('ok'),
    };
  }

  it('creates a non-unique index leading with id so idQuery does not COLLSCAN', async () => {
    const documents = fakeCollection();
    const collections = {
      documents,
      brainLogs: fakeCollection(),
      missions: fakeCollection(),
      missionRecoveryLeases: fakeCollection(),
      agents: fakeCollection(),
      executionCheckpoints: fakeCollection(),
      assistants: fakeCollection(),
      assistantTemplates: fakeCollection(),
      missionPlans: fakeCollection(),
      missionPhases: fakeCollection(),
      missionTasks: fakeCollection(),
      missionEvents: fakeCollection(),
    } as any;

    await initializeIndexes(collections);

    const idLeading = documents.createIndex.mock.calls.find(
      ([keys]) => keys && keys.id === 1 && Object.keys(keys)[0] === 'id',
    );
    expect(idLeading).toBeDefined();
    // Non-unique: the same third-party id may exist in more than one tenant.
    expect(idLeading?.[1]?.unique).toBeUndefined();
  });
});