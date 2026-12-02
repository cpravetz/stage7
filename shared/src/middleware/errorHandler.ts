import { ErrorRequestHandler, NextFunction, Request, Response } from 'express';
import { Stage7Error } from '../errors';
import { isProduction } from '../utils/environment';
import { logger } from '../utils/logger';
import { requestOperation } from './requestId';

/**
 * The production-safe last-resort envelope for untyped 500s (OD-19 D2):
 * a fixed message, the operation, and the request id — joinable to the
 * server log line, which keeps the real cause and stack. The real message
 * is added only outside production, and only as `details`, never as a
 * replacement for the envelope.
 */
export function safeFallbackEnvelope(req: Request, error: Error): Record<string, unknown> {
  return {
    success: false,
    error: 'Internal server error',
    statusCode: 500,
    operation: requestOperation(req),
    ...(req.id ? { requestId: req.id } : {}),
    ...(!isProduction() && error.message ? { details: { message: error.message } } : {}),
  };
}

/**
 * OD-19 D4: terminal JSON error handler. Mounted last in every service so
 * nothing falls through to Express's bare-text finalhandler: Stage7Errors
 * pass through toJson(), status-carrying errors keep their status, and every
 * other failure answers the production-safe envelope.
 */
export function errorHandler(): ErrorRequestHandler {
  return (err: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (res.headersSent) {
      // The response is already on the wire; only Express can finish it.
      next(err);
      return;
    }
    const error = err instanceof Error ? err : new Error(String(err));
    const status = err instanceof Stage7Error
      ? err.statusCode
      : (err as { statusCode?: unknown } | null)?.statusCode;
    const expectedFailure = typeof status === 'number' && status < 500;
    const context = {
      requestId: req.id,
      method: req.method,
      path: req.originalUrl || req.url,
    };
    if (expectedFailure) {
      logger.warn({ ...context, statusCode: status, err: error.message }, 'Request rejected');
    } else {
      logger.error({ ...context, err: error.message, stack: error.stack }, 'Unhandled request error');
    }

    if (err instanceof Stage7Error) {
      res.status(err.statusCode).json({
        ...err.toJson(),
        ...(req.id ? { requestId: req.id } : {}),
      });
      return;
    }
    if (typeof status === 'number' && status >= 400 && status < 600) {
      res.status(status).json({
        success: false,
        error: error.message,
        statusCode: status,
        ...(req.id ? { requestId: req.id } : {}),
      });
      return;
    }
    res.status(500).json(safeFallbackEnvelope(req, error));
  };
}
