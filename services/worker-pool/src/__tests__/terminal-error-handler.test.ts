import request from 'supertest';

/**
 * OD-19 D4: this service mounts the shared terminal JSON error handler and the
 * request-id middleware, so even a failure outside asyncHandler (a body-parse
 * error, a sync throw in middleware) answers JSON — never Express's
 * bare-text finalhandler.
 */

describe('worker-pool terminal error handling (OD-19 D4)', () => {
  // Same type the service declares (src/index.ts): express.Application, not the
  // e.Express factory type — they are not mutually assignable under @types/express 4.
  let app: import('express').Application;
  const previousEnv = process.env.NODE_ENV;

  beforeAll(async () => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'od19-jwt-test-secret';
    process.env.MASTER_KEY = process.env.MASTER_KEY || 'od19-master-key-test';
    app = (await import('../index')).default;
  });

  afterAll(() => {
    process.env.NODE_ENV = previousEnv;
  });

  it('answers an unhandled error with JSON and echoes X-Request-Id', async () => {
    const res = await request(app)
      .post('/api/workers/__od19_parse_probe')
      .set('Content-Type', 'application/json')
      .send('{"bad":');

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.type).toBe('application/json');
    expect(res.body.success).toBe(false);
    expect(res.headers['x-request-id']).toEqual(expect.any(String));
  });
});
