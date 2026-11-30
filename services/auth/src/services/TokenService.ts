import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { TokenPayload, AuthResult, User, ServiceAccount } from '../types';

const DEVELOPMENT_SECRET_GLOBAL_KEY = '__stage7_development_jwt_secret__';
const developmentSecretGlobal = globalThis as typeof globalThis & Record<string, string>;
const DEVELOPMENT_JWT_SECRET =
  developmentSecretGlobal[DEVELOPMENT_SECRET_GLOBAL_KEY] ||
  (developmentSecretGlobal[DEVELOPMENT_SECRET_GLOBAL_KEY] = randomBytes(32).toString('hex'));
export const USER_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
export const SERVICE_TOKEN_TTL_SECONDS = 24 * 60 * 60;

// Why: the fallback warning describes a deployment misconfiguration, not a
// per-request event — emit it once per process instead of once per token.
let warnedAboutDefaultSecret = false;

export class TokenService {
  private jwtSecret: string;

  constructor(secret?: string) {
    if (secret) {
      this.jwtSecret = secret;
      return;
    }
    this.jwtSecret = DEVELOPMENT_JWT_SECRET;
    if (!warnedAboutDefaultSecret) {
      warnedAboutDefaultSecret = true;
      console.warn(
        '[auth] JWT_SECRET is not set: using a process-random development secret. ' +
        'This fallback is not deployment-secured across process restarts — ' +
        'set JWT_SECRET before deploying.'
      );
    }
  }

  generateUserToken(user: User): string {
    const payload: TokenPayload = {
      sub: user.id,
      tenantId: user.tenantId,
      orgId: user.orgId,
      roles: user.roles,
      permissions: user.permissions,
      type: 'user',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + USER_TOKEN_TTL_SECONDS,
    };

    return jwt.sign(payload, this.jwtSecret);
  }

  generateServiceToken(service: ServiceAccount): string {
    const payload: TokenPayload = {
      sub: service.id,
      tenantId: service.tenantId,
      orgId: service.tenantId,
      roles: [],
      permissions: service.scopes,
      type: 'service',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + SERVICE_TOKEN_TTL_SECONDS,
    };

    return jwt.sign(payload, this.jwtSecret);
  }

  verifyToken(token: string): TokenPayload | null {
    try {
      const decoded = jwt.verify(token, this.jwtSecret) as TokenPayload;
      return decoded;
    } catch {
      return null;
    }
  }

  verifyExpiredTokenWithinWindow(token: string, windowSeconds: number): TokenPayload | null {
    try {
      const decoded = jwt.verify(token, this.jwtSecret, { ignoreExpiration: true }) as TokenPayload;
      if (
        decoded.type !== 'user'
        || typeof decoded.iat !== 'number'
        || typeof decoded.exp !== 'number'
        || decoded.iat < Math.floor(Date.now() / 1000) - windowSeconds
      ) {
        return null;
      }
      return decoded;
    } catch {
      return null;
    }
  }

  hashApiKey(apiKey: string): string {
    return bcrypt.hashSync(apiKey, 10);
  }

  compareApiKey(apiKey: string, hash: string): boolean {
    return bcrypt.compareSync(apiKey, hash);
  }
}
