import { NextFunction, Request, RequestHandler, Response } from 'express';
import { Stage7Error } from '../errors';
import { asyncHandler } from './asyncHandler';
import { TokenPayload } from '../types/auth';
import { httpRequest, interServiceTimeoutMs } from '../utils/httpClient';
import { stripTrailingSlashes } from '../utils/stripTrailingSlashes';
import { logger } from '../utils/logger';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Payload of the bearer token verified by `requireServiceToken`. */
      serviceTokenPayload?: TokenPayload;
    }
  }
}

interface VerifyResponse {
  success?: boolean;
  payload?: TokenPayload;
}

export interface RequireServiceTokenOptions {
  /** Auth service base URL; defaults to AUTH_URL or the compose service name. */
  authServiceUrl?: string;
  /** Token types accepted; defaults to both user and service tokens. */
  acceptedTypes?: TokenPayload['type'][];
  timeoutMs?: number;
}

/**
 * Why a token could not be verified. `auth_unavailable` means the auth service
 * itself could not be reached, so the token was never actually judged; the
 * others mean the auth service answered and rejected (or could not use) it.
 */
export type TokenVerificationFailure = 'auth_unavailable' | 'rejected' | 'malformed';

export interface TokenVerificationResult {
  payload?: TokenPayload;
  /** Set only when `payload` is undefined. */
  failure?: TokenVerificationFailure;
}

function authServiceBaseUrl(explicit?: string): string {
  return stripTrailingSlashes(explicit || process.env.AUTH_URL || 'http://auth:4300');
}

/**
 * Verify a bearer token against the auth service's `/verify` endpoint and
 * report WHY it failed, so a caller can tell an infrastructure outage (the
 * auth service, or the caller's own missing service identity, meant the token
 * was never judged) apart from a token the auth service genuinely refused.
 *
 * Callers that only care whether the token is good use
 * `verifyTokenWithAuthService` below, which fails closed either way.
 */
export async function diagnoseTokenWithAuthService(
  token: string,
  options: RequireServiceTokenOptions = {},
): Promise<TokenVerificationResult> {
  const url = `${authServiceBaseUrl(options.authServiceUrl)}/api/auth/verify`;
  let response: Awaited<ReturnType<typeof httpRequest>>;
  try {
    response = await httpRequest(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs: options.timeoutMs ?? interServiceTimeoutMs(),
    });
  } catch (error) {
    logger.warn(
      { err: error instanceof Error ? error.message : String(error) },
      'Auth service unreachable while verifying a bearer token',
    );
    return { failure: 'auth_unavailable' };
  }
  if (!response.ok) {
    return { failure: response.status >= 500 ? 'auth_unavailable' : 'rejected' };
  }
  let data: VerifyResponse;
  try {
    data = (await response.json()) as VerifyResponse;
  } catch {
    return { failure: 'malformed' };
  }
  if (!data?.payload) return { failure: 'malformed' };
  return { payload: data.payload };
}

/**
 * Verify a bearer token against the auth service's `/verify` endpoint.
 * Resolves to the token payload on success and `undefined` on any failure —
 * missing token, rejected token, or an unreachable auth service — so callers
 * fail closed.
 */
export async function verifyTokenWithAuthService(
  token: string,
  options: RequireServiceTokenOptions = {},
): Promise<TokenPayload | undefined> {
  return (await diagnoseTokenWithAuthService(token, options)).payload;
}

export function requireServiceToken(options: RequireServiceTokenOptions = {}): RequestHandler {
  return asyncHandler(async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const header = req.headers.authorization;
    const token = typeof header === 'string' && header.startsWith('Bearer ')
      ? header.slice(7).trim()
      : undefined;
    if (!token) {
      throw Stage7Error.unauthorized('Missing bearer token');
    }

    const result = await diagnoseTokenWithAuthService(token, options);
    if (!result.payload) {
      // The auth service could not be asked (down, timing out, overloaded), so
      // the token was never judged. Answering 401 would log a validly
      // authenticated user out for an infrastructure blip; 503 tells the caller
      // to retry. Only an actual rejection is a 401. A malformed verify response
      // is treated the same as an outage: the token was not judged either.
      if (result.failure === 'auth_unavailable') {
        throw new Stage7Error(
          'The authentication service could not verify the presented token; retry once it is reachable.',
          503,
        );
      }
      throw Stage7Error.unauthorized('Invalid or expired authentication token');
    }
    const payload = result.payload;
    if (options.acceptedTypes && !options.acceptedTypes.includes(payload.type)) {
      throw Stage7Error.forbidden('Token type not accepted for this route');
    }

    req.serviceTokenPayload = payload;
    next();
  });
}
