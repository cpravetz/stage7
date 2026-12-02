import { NextFunction, Request, Response } from 'express';
import { Stage7Error } from '@stage7/shared';
import { agentRouterErrorHandler } from '../routes/agents';

/**
 * OD-19 D3: the agent-runtime router-level rewrap must stop shipping raw
 * error messages through toJson() — untyped failures get the safe envelope,
 * and the failureCode passthrough for tool failures is preserved.
 */

function request(overrides: Record<string, unknown> = {}): Request {
  return { method: 'POST', url: '/probe', headers: {}, id: 'req-od19', ...overrides } as unknown as Request;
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

describe('agent-runtime router error rewrap (OD-19 D3)', () => {
  const previousEnv = process.env.NODE_ENV;
  const next = jest.fn() as NextFunction;

  afterEach(() => {
    process.env.NODE_ENV = previousEnv;
  });

  it('passes a Stage7Error through toJson with its own status', () => {
    process.env.NODE_ENV = 'production';
    const res = response();

    agentRouterErrorHandler(Stage7Error.notFound('Agent not found'), request(), res, next);

    expect(res.statusCode).toBe(404);
    expect(res.body).toMatchObject({ success: false, error: 'Agent not found', statusCode: 404 });
  });

  it('answers an untyped failure with the safe envelope, never the raw message (production)', () => {
    process.env.NODE_ENV = 'production';
    const res = response();

    agentRouterErrorHandler(new Error('connect ECONNREFUSED 172.18.0.5:3400'), request(), res, next);

    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({
      success: false,
      error: 'Internal server error',
      statusCode: 500,
      requestId: 'req-od19',
    });
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('ECONNREFUSED');
    expect(body).not.toContain('3400');
  });

  it('preserves the failureCode passthrough on the safe envelope', () => {
    process.env.NODE_ENV = 'production';
    const res = response();
    const failure = Object.assign(new Error('tool exploded'), { failureCode: 'TOOL_FAILED' });

    agentRouterErrorHandler(failure, request(), res, next);

    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ success: false, error: 'Internal server error', statusCode: 500, failureCode: 'TOOL_FAILED' });
    expect(JSON.stringify(res.body)).not.toContain('tool exploded');
  });
});
