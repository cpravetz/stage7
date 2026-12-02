import { NextFunction, Request, Response } from 'express';
import { Stage7Error } from '../src/errors';
import { asyncHandler } from '../src/middleware/asyncHandler';

function request(overrides: Record<string, unknown> = {}): Request {
  return {
    method: 'GET',
    originalUrl: '/api/artifacts/missions/mission-1/plan',
    url: '/api/artifacts/missions/mission-1/plan',
    params: { missionId: 'mission-1' },
    headers: {},
    ...overrides,
  } as unknown as Request;
}

function response() {
  const res = {
    headersSent: false,
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('asyncHandler', () => {
  const previousEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = previousEnv;
  });

  it('reports a known Stage7Error with its own status code', async () => {
    const res = response();
    const handler = asyncHandler(async () => {
      throw Stage7Error.notFound('Mission not found');
    });

    handler(request(), res, jest.fn() as NextFunction);
    await flush();

    expect(res.statusCode).toBe(404);
    expect(res.body).toMatchObject({ success: false, error: 'Mission not found', statusCode: 404 });
  });

  it('honours an HTTP status carried by a non-Stage7Error', async () => {
    const res = response();
    const handler = asyncHandler(async () => {
      throw Object.assign(new Error('Upstream service error'), { statusCode: 502 });
    });

    handler(request(), res, jest.fn() as NextFunction);
    await flush();

    expect(res.statusCode).toBe(502);
    expect(res.body).toMatchObject({ success: false, error: 'Upstream service error', statusCode: 502 });
  });

  it('hands the error to Express when the response has already started', async () => {
    const res = response();
    (res as { headersSent: boolean }).headersSent = true;
    const next = jest.fn() as NextFunction;
    const failure = new Error('stream failed');
    const handler = asyncHandler(async () => {
      throw failure;
    });

    handler(request(), res, next);
    await flush();

    expect(next).toHaveBeenCalledWith(failure);
    expect(res.statusCode).toBe(0);
  });

  it('answers untyped failures with the production-safe envelope (OD-19 D2)', async () => {
    process.env.NODE_ENV = 'production';
    const req = request({ id: 'req-123', route: { path: '/missions/:missionId/plan' }, baseUrl: '' });
    const res = response();
    const handler = asyncHandler(async () => {
      throw new TypeError("Cannot read properties of undefined (reading 'id')");
    });

    handler(req, res, jest.fn() as NextFunction);
    await flush();

    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({
      success: false,
      error: 'Internal server error',
      statusCode: 500,
      operation: 'stage7 GET /missions/:missionId/plan',
      requestId: 'req-123',
    });
    const body = JSON.stringify(res.body);
    expect(body).not.toContain("reading 'id'");
    expect(body).not.toContain('Middleware Internal server error');
  });

  it('adds the real message only as dev-only details, never replacing the envelope', async () => {
    process.env.NODE_ENV = 'development';
    const req = request({ id: 'req-124', route: { path: '/missions/:missionId/plan' }, baseUrl: '' });
    const res = response();
    const handler = asyncHandler(async () => {
      throw new TypeError("Cannot read properties of undefined (reading 'id')");
    });

    handler(req, res, jest.fn() as NextFunction);
    await flush();

    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({
      success: false,
      error: 'Internal server error',
      statusCode: 500,
      operation: 'stage7 GET /missions/:missionId/plan',
      requestId: 'req-124',
    });
    expect((res.body as { details?: { message?: string } }).details?.message).toContain("reading 'id'");
  });
});
