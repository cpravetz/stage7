import request from 'supertest';
import { app } from '../index';
import { missionClient } from '../routes/missions';

/**
 * OD-19 D3: the mission start and resume catch-alls must answer with typed,
 * operation-specific safe errors — the operator's opaque production 500 came
 * from exactly these boundaries. Raw causes stay in the server log keyed by
 * requestId; nothing identifying internals ships to the client.
 */

describe('temporal mission error boundaries (OD-19 D3)', () => {
  const previousEnv = process.env.NODE_ENV;

  beforeEach(() => {
    process.env.NODE_ENV = 'production';
  });

  afterEach(() => {
    process.env.NODE_ENV = previousEnv;
    jest.restoreAllMocks();
  });

  it('answers 503 with a safe message when the workflow scheduler cannot start the mission', async () => {
    jest.spyOn(missionClient, 'startMission')
      .mockRejectedValue(new Error('connect ECONNREFUSED 172.18.0.5:4100'));

    const res = await request(app)
      .post('/api/temporal/missions')
      .send({ missionId: 'm-od19', prompt: 'hello' });

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      success: false,
      error: 'Mission could not start: the workflow scheduler is unreachable.',
      statusCode: 503,
    });
    expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
    expect(JSON.stringify(res.body)).not.toContain('4100');
  });

  it('answers 500 with a fixed message when a mission cannot resume, never the raw cause', async () => {
    jest.spyOn(missionClient, 'resumeMission')
      .mockRejectedValue(new Error('Credential submission failed (500): VAULT_URL=http://vault:4000 sk-secret-token'));

    const res = await request(app)
      .post('/api/temporal/missions/wf-od19/start')
      .send({});

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      success: false,
      error: 'Mission could not resume.',
      statusCode: 500,
    });
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('sk-secret-token');
    expect(body).not.toContain('VAULT_URL');
    expect(body).not.toContain('Credential submission failed');
  });
});
