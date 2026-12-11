/**
 * The temporal scope check must call artifacts on a well-formed URL.
 *
 * scopedMissionRecord interpolated the validated artifacts base — a URL
 * object, whose string form ends in '/' — into `/api/...`, producing
 * `http://artifacts:4200//api/...`. Express does not route `//api/*`, so
 * artifacts answered 404 and every identity-bearing mission read reported
 * "Mission not found" while the mission existed; unscoped reads skipped the
 * check and kept working, which made the failure look like a missing record.
 *
 * The regression guard: the URL httpRequest receives carries the service
 * origin with a single slash before /api.
 */

// The missions route module captures the artifacts base at require time.
process.env.ARTIFACTS_URL = 'http://artifacts:4200';

jest.mock('@stage7/shared', () => ({
  ...jest.requireActual('@stage7/shared'),
  httpRequest: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { httpRequest } = require('@stage7/shared');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const missionsRoutes = require('../routes/missions').default;

import express, { Application } from 'express';
import request from 'supertest';

function buildApp(): Application {
  const app = express();
  app.use('/api/temporal', missionsRoutes);
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status((err as { statusCode?: number }).statusCode ?? 500).json({ error: err.message });
  });
  return app;
}

function mockedRecord(): void {
  (httpRequest as jest.Mock).mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ missionId: 'e2e-mission', tenantId: 'tenant-1' }),
  });
}

describe('temporal mission scope-check URL (no double slash)', () => {
  const app = buildApp();

  beforeEach(() => {
    (httpRequest as jest.Mock).mockReset();
    mockedRecord();
  });

  it('calls artifacts on the service origin with a single /api slash', async () => {
    const res = await request(app)
      .get('/api/temporal/missions/e2e-mission')
      .set('x-stage7-tenant-id', 'tenant-1')
      .set('x-stage7-user-id', 'user-admin');
    expect(res.status).toBe(200);
    // The route calls artifacts twice: the scope check, then the result read.
    expect(httpRequest).toHaveBeenCalledTimes(2);
    for (const [calledUrl] of (httpRequest as jest.Mock).mock.calls) {
      expect(calledUrl).toBe('http://artifacts:4200/api/artifacts/missions/e2e-mission');
      expect(String(calledUrl)).not.toContain('//api');
    }
  });

  it('forwards the caller identity headers to the artifacts check', async () => {
    await request(app)
      .get('/api/temporal/missions/e2e-mission')
      .set('x-stage7-tenant-id', 'tenant-1')
      .set('x-stage7-user-id', 'user-admin');
    const [, options] = (httpRequest as jest.Mock).mock.calls[0];
    expect(options.headers).toMatchObject({
      'x-stage7-tenant-id': 'tenant-1',
      'x-stage7-user-id': 'user-admin',
    });
  });

  it('strips the mission- workflow prefix for the artifacts lookup', async () => {
    await request(app)
      .get('/api/temporal/missions/mission-SMS1204001')
      .set('x-stage7-tenant-id', 'tenant-1')
      .set('x-stage7-user-id', 'user-admin');
    const [calledUrl] = (httpRequest as jest.Mock).mock.calls[0];
    expect(calledUrl).toBe('http://artifacts:4200/api/artifacts/missions/SMS1204001');
    expect(String(calledUrl)).not.toContain('//api');
  });
});
