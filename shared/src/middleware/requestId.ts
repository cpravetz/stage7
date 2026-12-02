import { randomUUID } from 'crypto';
import type { Logger } from 'pino';
import { NextFunction, Request, RequestHandler, Response } from 'express';
import { logger } from '../utils/logger';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Correlation id for this request: a client-supplied X-Request-Id or a minted UUID. */
      id?: string;
      /** Pino child logger bound to the request id. */
      log?: Logger;
    }
  }
}

/**
 * A stable, route-derived tag for the failing operation (e.g.
 * `temporal POST /missions/:workflowId/start`): safe to ship to clients and
 * joinable against server logs. Derived from the matched route pattern and
 * the service name — never from user input.
 */
export function requestOperation(req: Request): string {
  const service = process.env.SERVICE_NAME || 'stage7';
  const route = req.route?.path;
  const routePath = route === undefined ? undefined : String(route);
  return routePath
    ? `${service} ${req.method} ${routePath}`.trim()
    : `${service} ${req.method}`;
}

/**
 * OD-19 D1: assign every request a correlation id — a client-supplied
 * X-Request-Id is echoed (not trusted for identity), otherwise one is minted
 * with the stdlib crypto UUID. The id is echoed back on the response and
 * bound to a pino child logger so server logs join the client response.
 * Mount before routers in every service.
 */
export function requestId(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const incoming = req.headers['x-request-id'];
    const supplied = typeof incoming === 'string' ? incoming.trim() : undefined;
    req.id = supplied || randomUUID();
    res.setHeader('X-Request-Id', req.id);
    req.log = logger.child({ requestId: req.id });
    next();
  };
}
