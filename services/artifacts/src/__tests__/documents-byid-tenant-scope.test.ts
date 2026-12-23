import express, { Application } from 'express';
import request from 'supertest';

/**
 * OD-54 rework F1 regression: the by-id GET/DELETE document routes must scope
 * a headerless service caller's operation to the `?tenantId=` query tenant.
 *
 * The defect this pins: `documentTenant` read only headers and body, so a
 * headerless by-id read/delete (the Haux settings-document access pattern)
 * was unscoped — `findOne({ id })` matched every tenant's document and a
 * cross-tenant read/delete succeeded.
 *
 * The service is stubbed (the store's scoping itself is proven elsewhere);
 * what is under test here is that the ROUTE puts the explicit query tenant on
 * the store call when no verified header exists, and that the verified header
 * still wins over a disagreeing query tenant.
 */

jest.mock('../services/ArtifactsService', () => {
  const service = {
    ready: jest.fn(async () => undefined),
    isPersistenceAvailable: jest.fn(() => true),
    getDocument: jest.fn(),
    deleteDocument: jest.fn(),
    createDocument: jest.fn(),
    updateDocument: jest.fn(),
    queryDocuments: jest.fn(),
    getMissionState: jest.fn(),
    listMissionStates: jest.fn(),
    missionOwnedBy: jest.fn(),
    listPendingApprovals: jest.fn(),
    saveMissionState: jest.fn(),
    listMissionEvents: jest.fn(),
    getMissionPlan: jest.fn(),
  };
  return { artifactsService: service, ArtifactsService: jest.fn(() => service) };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const documentsRoutes = require('../routes/documents').default;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { artifactsService: service } = require('../services/ArtifactsService');

function buildApp(): Application {
  const app = express();
  app.use(express.json());
  app.use('/api/artifacts/documents', documentsRoutes);
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status((err as { statusCode?: number }).statusCode ?? 500).json({ error: err.message });
  });
  return app;
}

describe('by-id document routes honor the query tenant for headerless callers (OD-54 F1)', () => {
  beforeEach(() => {
    (service.getDocument as jest.Mock).mockReset();
    (service.deleteDocument as jest.Mock).mockReset();
  });

  it('a headerless GET carries the query tenant into the store call', async () => {
    (service.getDocument as jest.Mock).mockResolvedValue({ id: 'haux/connection', tenantId: 'tenant-a' });

    const res = await request(buildApp())
      .get('/api/artifacts/documents/haux%2Fconnection?tenantId=tenant-a')
      .send();

    expect(res.status).toBe(200);
    expect(service.getDocument).toHaveBeenCalledWith('haux/connection', undefined, 'tenant-a');
  });

  it('a headerless GET with no query tenant stays unscoped (legacy service contract)', async () => {
    (service.getDocument as jest.Mock).mockResolvedValue({ id: 'x' });

    await request(buildApp()).get('/api/artifacts/documents/some-doc').send();

    expect(service.getDocument).toHaveBeenCalledWith('some-doc', undefined, undefined);
  });

  it('a headerless DELETE carries the query tenant into the store call', async () => {
    (service.deleteDocument as jest.Mock).mockResolvedValue(true);

    const res = await request(buildApp())
      .delete('/api/artifacts/documents/haux%2Fconnection?tenantId=tenant-a')
      .send();

    expect(res.status).toBe(204);
    expect(service.deleteDocument).toHaveBeenCalledWith('haux/connection', undefined, 'tenant-a');
  });

  it('the verified header wins over a disagreeing query tenant (mismatch → 403)', async () => {
    const res = await request(buildApp())
      .get('/api/artifacts/documents/haux%2Fconnection?tenantId=tenant-b')
      .set('x-stage7-tenant-id', 'tenant-a')
      .send();

    expect(res.status).toBe(403);
    expect(service.getDocument).not.toHaveBeenCalled();
  });

  it('an identified user with a query tenant but no verified tenant is refused', async () => {
    const res = await request(buildApp())
      .get('/api/artifacts/documents/haux%2Fconnection?tenantId=tenant-a')
      .set('x-stage7-user-id', 'user-1')
      .send();

    expect(res.status).toBe(403);
    expect(service.getDocument).not.toHaveBeenCalled();
  });
});
