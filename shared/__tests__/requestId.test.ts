import { NextFunction, Request, Response } from 'express';
import { logger } from '../src/utils/logger';
import { requestId } from '../src/middleware/requestId';

/**
 * OD-19 D1: every request carries a correlation id — a client-supplied
 * X-Request-Id is echoed (not trusted for identity), otherwise one is minted
 * with the stdlib crypto UUID. The id is echoed back on the response and
 * bound to a pino child logger so server logs join the client response.
 */

function request(headers: Record<string, string> = {}): Request {
  return { headers, method: 'GET', url: '/probe' } as unknown as Request;
}

function response() {
  const res = {
    headers: {} as Record<string, unknown>,
    setHeader(name: string, value: unknown) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },
    getHeader(name: string) {
      return this.headers[name.toLowerCase()];
    },
  };
  return res as unknown as Response;
}

describe('requestId middleware', () => {
  it('echoes a client-supplied X-Request-Id instead of minting one', () => {
    const req = request({ 'x-request-id': 'client-op-42' });
    const res = response();
    const next = jest.fn() as NextFunction;

    requestId()(req, res, next);

    expect(req.id).toBe('client-op-42');
    expect(res.getHeader('X-Request-Id')).toBe('client-op-42');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('mints a UUID when no X-Request-Id header is present', () => {
    const req = request();
    const res = response();

    requestId()(req, res, jest.fn() as NextFunction);

    expect(req.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(res.getHeader('X-Request-Id')).toBe(req.id);
  });

  it('treats a blank header as absent and mints a fresh id', () => {
    const req = request({ 'x-request-id': '   ' });
    const res = response();

    requestId()(req, res, jest.fn() as NextFunction);

    expect(req.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('mints distinct ids for consecutive requests', () => {
    const first = request();
    const second = request();

    requestId()(first, response(), jest.fn() as NextFunction);
    requestId()(second, response(), jest.fn() as NextFunction);

    expect(first.id).not.toBe(second.id);
  });

  it('exposes a pino child logger bound to the request id', () => {
    const child = jest.spyOn(logger, 'child').mockReturnValue({ child: () => undefined } as never);
    const req = request({ 'x-request-id': 'client-op-42' });

    requestId()(req, response(), jest.fn() as NextFunction);

    expect(child).toHaveBeenCalledWith({ requestId: 'client-op-42' });
    expect(req.log).toBeDefined();
  });
});
