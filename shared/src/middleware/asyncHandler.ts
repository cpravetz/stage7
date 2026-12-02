import { Request, Response, NextFunction } from 'express';
import { Stage7Error } from '../errors';
import { logger } from '../utils/logger';
import { safeFallbackEnvelope } from './errorHandler';

/**
 * Wraps a route handler (sync or async) so a rejected promise becomes a response instead
 * of an unhandled rejection. The failure is always logged with its request
 * context; the response keeps the production-safe envelope with the operation
 * and request id, so an opaque 500 is always joinable to its log line.
 */
export const asyncHandler = (
  fn: (req: Request, res: Response, next: NextFunction) => void | Response | Promise<void | Response>
) => {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch((err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err));
      const params = (req.params || {}) as Record<string, unknown>;
      const context = {
        method: req.method,
        path: req.originalUrl || req.url,
        ...(req.id ? { requestId: req.id } : {}),
        ...(params.missionId ? { missionId: params.missionId } : {}),
      };
      const status = err instanceof Stage7Error
        ? err.statusCode
        : (err as { statusCode?: unknown } | null)?.statusCode;
      const expectedFailure = typeof status === 'number' && status < 500;
      if (expectedFailure) {
        // An expected client error is not a server fault; keep it out of the
        // error log without hiding the request that produced it.
        logger.warn({ ...context, statusCode: status, err: error.message }, 'Request rejected');
      } else {
        logger.error({ ...context, err: error.message, stack: error.stack }, 'Unhandled request error');
      }

      if (res.headersSent) {
        // The response is already on the wire; only Express can finish it.
        next(error);
        return;
      }
      if (err instanceof Stage7Error) {
        // OD-19: every error response echoes the request id (envelope-superset,
        // never a leak) so clients can quote it against server logs.
        res.status(err.statusCode).json({
          ...err.toJson(),
          ...(req.id ? { requestId: req.id } : {}),
        });
        return;
      }
      if (typeof status === 'number' && status >= 400 && status < 600) {
        // Errors from libraries and services often carry their own HTTP status;
        // honouring it keeps a bad request from being reported as a server bug.
        res.status(status).json({
          success: false,
          error: error.message,
          statusCode: status,
          ...(req.id ? { requestId: req.id } : {}),
        });
        return;
      }
      // OD-19 D2: one production-safe envelope in every environment; the real
      // message may be added as dev-only details, never replace the envelope.
      res.status(500).json(safeFallbackEnvelope(req, error));
    });
  };
};