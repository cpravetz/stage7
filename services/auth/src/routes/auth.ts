import bcrypt from 'bcryptjs';
import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { asyncHandler, healthRouter, Stage7Error, logger } from '@stage7/shared';
import { TokenService } from '../services/TokenService';
import { RBACService } from '../services/RBACService';
import { LoginRequest, RegisterRequest, ServiceAuthRequest, AuthResult, User, ServiceAccount, TokenPayload } from '../types';
import { PersistentUserStore, PersistentServiceAccountStore } from '../data/stores';
import { randomUUID, createHmac } from 'node:crypto';

const router: Router = Router();
const tokenService = new TokenService(process.env.JWT_SECRET);
// Exported for tests that must mint a token this router will accept; the
// development fallback secret is process-random, so it cannot be guessed.
export const authTokenService = tokenService;

/**
 * How long AFTER expiry a user token may still be refreshed.
 *
 * This is deliberately measured from `exp`, not `iat`. With a 7-day TTL, a
 * window measured from `iat` expires at the exact instant the token does, so
 * a browser that refreshed a single second late got a 401 and was thrown back
 * to the login screen. A validly signed, unmodified, merely-late token is
 * refreshable for this grace period; anything forged or tampered with still
 * fails signature verification inside `verifyExpiredTokenWithinWindow`.
 */
const USER_REFRESH_WINDOW_SECONDS = 30 * 24 * 60 * 60;
const rbacService = new RBACService();

const userStore = new PersistentUserStore();
const serviceStore = new PersistentServiceAccountStore();

const DEFAULT_ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@example.com';
const DEFAULT_ADMIN_TENANT = process.env.ADMIN_TENANT || 'tenant-1';

// bcryptjs cost 10 — matches the TokenService.hashApiKey convention.
const BCRYPT_COST = 10;

// Per-IP limits on the credential and token routes (CodeQL: authorization
// routes must be rate-limited). The gateway's 300/min proxy limiter is the
// edge control; it does not forward client IPs, so these aggregate per
// gateway IP in proxied deployments — direct-port access is the primary
// surface blunted here. Limits are sized to stay above real multi-user load.
const AUTH_WINDOW_MS = 15 * 60_000;
const credentialLimiter = rateLimit({
  windowMs: AUTH_WINDOW_MS,
  limit: 50, // login / register / service auth
  standardHeaders: 'draft-7',
  legacyHeaders: false,
});
const tokenLimiter = rateLimit({
  windowMs: AUTH_WINDOW_MS,
  limit: 200, // refresh — the 401-recovery cycle is legitimate traffic
  standardHeaders: 'draft-7',
  legacyHeaders: false,
});
/**
 * `/verify` is called by every backend service on every authenticated request
 * (the gateway and Vault both verify the caller's token this way). It is not a
 * credential-guessing surface — the token itself is the credential and is
 * signature-checked — so throttling it only ever punished valid, busy users:
 * once the shared window tripped, `verify` answered 429 and every service
 * reported a perfectly valid session as "invalid or expired". It keeps a much
 * higher ceiling purely as a blunt amplification guard.
 */
const verifyLimiter = rateLimit({
  windowMs: AUTH_WINDOW_MS,
  limit: 20_000,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
});

/** Pure: copy a user without its passwordHash — the hash never leaves the service. */
const stripPasswordHash = (user: User): Omit<User, 'passwordHash'> => {
  const copy: Omit<User, 'passwordHash'> & { passwordHash?: string } = { ...user };
  delete copy.passwordHash;
  return copy;
};

async function ensureDefaultAdmin(): Promise<User> {
  const existing = await userStore.findByEmail(DEFAULT_ADMIN_EMAIL);
  if (existing) {
    const adminPassword = process.env.ADMIN_PASSWORD;
    if (adminPassword) {
      const passwordMatches = existing.passwordHash
        ? await bcrypt.compare(adminPassword, existing.passwordHash)
        : false;
      if (!passwordMatches) {
        return userStore.create({
          ...existing,
          passwordHash: await bcrypt.hash(adminPassword, BCRYPT_COST),
        });
      }
    }
    return existing;
  }

  // Deliberately fail closed: an admin seeded without ADMIN_PASSWORD has no
  // usable credential (login refuses hash-less accounts) rather than a
  // default password. Set ADMIN_PASSWORD and restart to seed a usable one.
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword) {
    logger.warn(
      `[auth] ADMIN_PASSWORD is not set: seeding ${DEFAULT_ADMIN_EMAIL} without a credential. ` +
      'Login for this account will be refused until ADMIN_PASSWORD is set and the service is restarted.'
    );
  }

  return userStore.create({
    id: 'user-admin',
    tenantId: DEFAULT_ADMIN_TENANT,
    orgId: 'org-1',
    email: DEFAULT_ADMIN_EMAIL,
    name: 'Admin User',
    roles: ['admin'],
    permissions: ['read', 'write', 'delete'],
    metadata: {},
    ...(adminPassword ? { passwordHash: await bcrypt.hash(adminPassword, BCRYPT_COST) } : {}),
  });
}

/**
 * Seed the service accounts that other services authenticate to the Vault with.
 *
 * The tool-executor mints a service token (`POST /api/auth/service/auth`) and
 * presents it to Vault, which derives the tenant from the verified token. That
 * requires an account whose API key hash matches the key the tool-executor
 * presents. Nothing used to create it, so a fresh install could not resolve any
 * credential: tool runs failed with 'no service identity' and the mission
 * surfaced a 500.
 *
 * The key is DERIVED from JWT_SECRET rather than configured separately: this
 * already-required, already-generated, already-shared secret is what lets the
 * auth service and the tool-executor agree on the key with no new operator
 * action and no new .env variable. Because the derivation is deterministic, a
 * restart re-derives the same key and the seed stays a no-op.
 */
const TOOL_EXECUTOR_SERVICE_ID = 'tool-executor';
const TOOL_EXECUTOR_SERVICE_TENANT = 'tenant-1';

/** A stable 32-char key for a service account, derived from JWT_SECRET. */
function derivedServiceApiKey(serviceId: string): string | undefined {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) return undefined;
  return createHmac('sha256', jwtSecret).update(`stage7-service:${serviceId}`).digest('hex').slice(0, 32);
}

async function ensureServiceAccount(config: {
  serviceId: string;
  name: string;
  apiKey: string | undefined;
  tenantId: string;
  scopes: string[];
}): Promise<void> {
  if (!config.apiKey) {
    logger.warn(
      `[auth] JWT_SECRET is not set, so service '${config.serviceId}' cannot be seeded. ` +
      'Any service using it cannot authenticate to the Vault until JWT_SECRET is set and auth restarts.',
    );
    return;
  }
  const existing = await serviceStore.findByServiceId(config.serviceId);
  if (existing) {
    // Only rewrite when the stored key no longer matches, so a restart is a
    // no-op and a changed JWT_SECRET re-derives and re-seeds the key.
    const matches = existing.apiKeyHash ? await bcrypt.compare(config.apiKey, existing.apiKeyHash) : false;
    if (matches) return;
    await serviceStore.create({
      ...existing,
      tenantId: config.tenantId,
      scopes: config.scopes,
      apiKeyHash: tokenService.hashApiKey(config.apiKey),
    });
    return;
  }
  await serviceStore.create({
    id: `service-${config.serviceId}`,
    tenantId: config.tenantId,
    name: config.name,
    serviceId: config.serviceId,
    scopes: config.scopes,
    apiKeyHash: tokenService.hashApiKey(config.apiKey),
  });
}

/**
 * Resolves once the module-load admin seed attempt settles. Exported so test
 * harnesses can await seeding deterministically — the seed does real bcrypt
 * work and no longer completes within the first request's microtasks.
 */
export const adminSeedReady: Promise<void> = Promise.all([
  ensureDefaultAdmin().then(() => undefined),
  ensureServiceAccount({
    serviceId: TOOL_EXECUTOR_SERVICE_ID,
    name: 'Tool Executor',
    apiKey: derivedServiceApiKey(TOOL_EXECUTOR_SERVICE_ID),
    // Must match the tenant whose secrets the tool-executor resolves, otherwise
    // the Vault scopes every lookup to the wrong tenant and it finds nothing.
    tenantId: TOOL_EXECUTOR_SERVICE_TENANT,
    scopes: ['vault:read', 'vault:write'],
  }),
])
  .then(() => undefined)
  .catch((err) => {
    console.error('Failed to seed default admin or service accounts:', err);
  });

router.use(healthRouter({ service: 'auth' }));

router.post('/login', credentialLimiter, asyncHandler(async (req: Request, res: Response) => {
  const { email, password, tenantId } = req.body as LoginRequest;

  // Mongo filters must never see a non-string field (operator-injection
  // class, e.g. { email: { $ne: null } } from a JSON body).
  if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
    throw Stage7Error.badRequest('Email and password are required');
  }

  const user = await userStore.findByEmail(email);
  if (!user) {
    throw Stage7Error.unauthorized('Invalid credentials');
  }

  if (tenantId && user.tenantId !== tenantId) {
    throw Stage7Error.unauthorized('Invalid tenant');
  }

  // Fail closed: an account without a stored hash (e.g. seeded without
  // ADMIN_PASSWORD, or created by the bearer-gated admin POST /users) can
  // never authenticate. The real reason is logged server-side only — the
  // response never discloses account state.
  if (!user.passwordHash) {
    logger.error({ email }, 'Login failed: account has no passwordHash set');
    throw Stage7Error.unauthorized('Invalid credentials');
  }

  if (!(await bcrypt.compare(password, user.passwordHash))) {
    logger.error({ email }, 'Login failed: password does not match');
    throw Stage7Error.unauthorized('Invalid credentials');
  }

  const token = tokenService.generateUserToken(user);
  const result: AuthResult = {
    success: true,
    user: stripPasswordHash(user),
    token,
  };

  res.status(200).json(result);
}));

/**
 * Public self-registration — the only path that creates an account with a
 * usable credential. The gateway allowlists `auth/register`; POST /users
 * stays the bearer-gated admin path (it discards passwords and therefore
 * creates only fail-closed accounts).
 */
router.post('/register', credentialLimiter, asyncHandler(async (req: Request, res: Response) => {
  const { email, password, name, tenantId, orgId } = req.body as RegisterRequest;

  if (
    !email || !password || password.length < 8 ||
    typeof email !== 'string' || typeof password !== 'string'
  ) {
    throw Stage7Error.badRequest('Email and a password of at least 8 characters are required');
  }

  if (await userStore.findByEmail(email)) {
    throw new Stage7Error('Email already registered', 409);
  }

  const user = await userStore.create({
    id: `user-${randomUUID()}`,
    tenantId: typeof tenantId === 'string' && tenantId.trim() ? tenantId.trim() : 'tenant-1',
    orgId: typeof orgId === 'string' && orgId.trim() ? orgId.trim() : (typeof tenantId === 'string' && tenantId.trim() ? tenantId.trim() : 'org-1'),
    email,
    name: name || email,
    roles: ['user'],
    permissions: ['read'],
    metadata: {},
    passwordHash: await bcrypt.hash(password, BCRYPT_COST),
  });

  // The register flow stores the returned session and lands on the
  // Dashboard, so the response mints the token the same way login does.
  const token = tokenService.generateUserToken(user);
  res.status(201).json({ success: true, user: stripPasswordHash(user), token });
}));

router.post('/service/auth', credentialLimiter, asyncHandler(async (req: Request, res: Response) => {
  const { serviceId, apiKey } = req.body as ServiceAuthRequest;

  if (!serviceId || !apiKey) {
    throw Stage7Error.badRequest('serviceId and apiKey are required');
  }

  const service = await serviceStore.findByServiceId(serviceId);
  if (!service || !tokenService.compareApiKey(apiKey, service.apiKeyHash)) {
    throw Stage7Error.unauthorized('Invalid service credentials');
  }

  const token = tokenService.generateServiceToken(service);
  const result: AuthResult = {
    success: true,
    service,
    token,
  };

  res.status(200).json(result);
}));

// Expired-but-well-signed user tokens remain refreshable for seven days after
// issuance, matching the access-token lifetime. Old or malformed tokens and
// service tokens are rejected instead of minting another session.
const decodeExpiredToken = (token: string): TokenPayload | null => {
  return tokenService.verifyExpiredTokenWithinWindow(token, USER_REFRESH_WINDOW_SECONDS);
};

router.post('/refresh', tokenLimiter, asyncHandler(async (req: Request, res: Response) => {
  const { token } = req.body;

  if (!token) {
    throw Stage7Error.badRequest('Token is required');
  }

  const payload = tokenService.verifyToken(token) || decodeExpiredToken(token);
  if (!payload) {
    throw Stage7Error.unauthorized('Invalid or expired token');
  }

  const user = await userStore.findById(payload.sub);
  if (!user) {
    throw Stage7Error.unauthorized('User not found');
  }

  const newToken = tokenService.generateUserToken(user);
  res.status(200).json({ success: true, token: newToken });
}));

router.get('/verify', verifyLimiter, asyncHandler(async (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    throw Stage7Error.unauthorized('Missing token');
  }

  const token = authHeader.slice(7);
  const payload = tokenService.verifyToken(token);
  if (!payload) {
    throw Stage7Error.unauthorized('Invalid or expired token');
  }

  res.status(200).json({ success: true, payload });
}));

router.post('/users/:id/roles', asyncHandler(async (req: Request, res: Response) => {
  const userId = req.params.id as string;
  const { role } = req.body;

  if (!role) {
    throw Stage7Error.badRequest('Role is required');
  }

  rbacService.assignRole(userId, role);
  res.status(200).json({ success: true, userId, roles: rbacService.getRoles(userId) });
}));

router.post('/users', asyncHandler(async (req: Request, res: Response) => {
  const { email, password, name, tenantId, roles, permissions } = req.body;

  if (!email || !password) {
    throw Stage7Error.badRequest('Email and password are required');
  }

  const existing = await userStore.findByEmail(email);
  if (existing) {
    throw Stage7Error.badRequest('User already exists');
  }

  const user = await userStore.create({
    id: `user-${Date.now()}`,
    tenantId: tenantId || 'tenant-1',
    orgId: 'org-1',
    email,
    name: name || email,
    roles: roles || ['user'],
    permissions: permissions || ['read'],
    metadata: {},
  });

  res.status(201).json({ success: true, user });
}));

router.get('/users', asyncHandler(async (_req: Request, res: Response) => {
  const users = await userStore.list();
  res.json({ users: users.map(stripPasswordHash) });
}));

router.post('/services', asyncHandler(async (req: Request, res: Response) => {
  const { name, serviceId, scopes, apiKey, tenantId } = req.body;

  if (!name || !serviceId) {
    throw Stage7Error.badRequest('name and serviceId are required');
  }

  const existing = await serviceStore.findByServiceId(serviceId);
  if (existing) {
    throw Stage7Error.badRequest('Service already exists');
  }

  const keyHash = tokenService.hashApiKey(apiKey || `sk-${randomUUID()}`);

  const service: ServiceAccount = {
    id: `service-${Date.now()}`,
    // A service token carries its tenant (vault derives tenant identity from
    // the verified token), so the caller may register the account in the
    // tenant it serves; 'tenant-1' stays the default for operator convenience.
    tenantId: typeof tenantId === 'string' && tenantId.trim() ? tenantId.trim() : 'tenant-1',
    name,
    serviceId,
    scopes: scopes || ['read'],
    apiKeyHash: keyHash,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  await serviceStore.create(service);
  res.status(201).json({ success: true, service: { id: service.id, name: service.name, serviceId: service.serviceId, scopes: service.scopes } });
}));

router.get('/services', asyncHandler(async (_req: Request, res: Response) => {
  const services = await serviceStore.list();
  res.json({ services });
}));

export default router;