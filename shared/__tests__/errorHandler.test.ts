import { NextFunction, Request, Response } from 'express';
import { Stage7Error } from '../src/errors';
import { errorHandler } from '../src/middleware/errorHandler';

/**
 * OD-19 D4: the terminal JSON error handler every service mounts. It must
 * pass typed errors through, honour status-carrying errors, and answer every
 * other failure with the production-safe envelope — never Express's
 * bare-text finalhandler, never a raw error message.
 */

function request(overrides: Record<string, unknown> = {}): Request {
  return {
    method: 'POST',
    url: '/api/brain/__probe',
    headers: {},
    id: 'req-abc',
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

describe('errorHandler (terminal)', () => {
  const previousEnv = process.env.NODE_ENV;
  const next = jest.fn() as NextFunction;

  afterEach(() => {
    process.env.NODE_ENV = previousEnv;
  });

  it('passes a Stage7Error through toJson with its own status', () => {
    const res = response();

    errorHandler()(Stage7Error.notFound('Mission not found'), request(), res, next);

    expect(res.statusCode).toBe(404);
    expect(res.body).toMatchObject({ success: false, error: 'Mission not found', statusCode: 404 });
  });

  it('honours an HTTP status carried by a non-Stage7Error', () => {
    const res = response();

    errorHandler()(Object.assign(new Error('Upstream service error'), { statusCode: 502 }), request(), res, next);

    expect(res.statusCode).toBe(502);
    expect(res.body).toMatchObject({ success: false, error: 'Upstream service error', statusCode: 502 });
  });

  it('answers an untyped failure with the safe envelope and never the raw message (production)', () => {
    process.env.NODE_ENV = 'production';
    const res = response();

    errorHandler()(
      new Error('connect ECONNREFUSED 172.18.0.5:4100'),
      request({ route: { path: '/missions/:missionId/plan' }, baseUrl: '' }),
      res,
      next,
    );

    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({
      success: false,
      error: 'Internal server error',
      statusCode: 500,
      operation: 'stage7 POST /missions/:missionId/plan',
      requestId: 'req-abc',
    });
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('ECONNREFUSED');
    expect(body).not.toContain('4100');
    expect(body).not.toContain('details');
  });

  it('adds the raw message only as dev-only details without replacing the envelope', () => {
    process.env.NODE_ENV = 'development';
    const res = response();

    errorHandler()(new Error('connect ECONNREFUSED 172.18.0.5:4100'), request(), res, next);

    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ success: false, error: 'Internal server error', statusCode: 500, requestId: 'req-abc' });
    expect((res.body as { details?: { message?: string } }).details?.message).toContain('ECONNREFUSED');
  });

  it('hands the error to Express when the response has already started', () => {
    const res = response();
    (res as { headersSent: boolean }).headersSent = true;
    const nextOnStarted = jest.fn() as NextFunction;
    const failure = new Error('stream failed');

    errorHandler()(failure, request(), res, nextOnStarted);

    expect(nextOnStarted).toHaveBeenCalledWith(failure);
    expect(res.statusCode).toBe(0);
  });
});
