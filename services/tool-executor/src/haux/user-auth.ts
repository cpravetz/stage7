import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { httpRequest, interServiceTimeoutMs, logger, resolveDataRoot, Stage7Error } from '@stage7/shared';
import { readHauxHookSecret, readHauxTenantConfig } from './tenant-config';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const BINDING_TTL = 30 * DAY;

type UserAuthState = 'signed-in' | 'signed-out' | 'unknown';
interface AuthRecord {
  tenant: string;
  user: string;
  connection: string;
  binding: string;
  aliases: string[];
  aliasExpiries?: Record<string, number>;
  bindingExpiresAt: number;
  renewAt: number;
  sessionExpiresAt: number;
  state?: UserAuthState;
  observedAt?: string;
  expiresAt?: string;
}

function authDirectory(): string {
  return process.env.HAUX_USER_AUTH_DIR || join(resolveDataRoot(), 'haux-user-auth');
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function recordPath(id: string): string {
  return join(authDirectory(), `${digest(id)}.json`);
}

function records(): AuthRecord[] {
  if (!existsSync(authDirectory())) return [];
  const result: AuthRecord[] = [];
  for (const file of readdirSync(authDirectory())) {
    if (!file.endsWith('.json')) continue;
    const record = JSON.parse(readFileSync(join(authDirectory(), file), 'utf8')) as AuthRecord;
    if (typeof record.binding !== 'string' || !Array.isArray(record.aliases) || typeof record.tenant !== 'string') {
      throw new Error('Invalid Haux user-auth record');
    }
    result.push(record);
  }
  return result;
}

function save(record: AuthRecord): void {
  mkdirSync(authDirectory(), { recursive: true, mode: 0o700 });
  const file = recordPath(`${record.tenant}:${record.user}:${record.connection}:${record.aliases[0]}`);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  renameSync(tmp, file);
}

function findRecord(tenant: string, user: string, connection: string, binding: string): AuthRecord | undefined {
  return records().find((record) =>
    record.tenant === tenant && record.user === user && record.connection === connection &&
    hasBinding(record, binding));
}

function hasBinding(record: AuthRecord, binding: string): boolean {
  if (record.binding === binding) return true;
  return record.aliases.includes(binding) && (record.aliasExpiries?.[binding] ?? 0) > Date.now();
}

export function validHauxBinding(value: unknown): value is string {
  return typeof value === 'string' && /^hauxb_[A-Za-z0-9_-]{1,500}$/.test(value);
}

export function hauxReferenceOwner(tenant: string, connection: string, binding: string): string | undefined {
  return records().find((record) => record.tenant === tenant && record.connection === connection &&
    hasBinding(record, binding) && record.state === 'signed-in' && record.sessionExpiresAt > Date.now())?.user;
}

interface Connection {
  origin: string;
  id: string;
  secret: string;
}

async function connectionFor(tenant: string): Promise<Connection> {
  const config = await readHauxTenantConfig(tenant);
  if (!config?.hauxOrigin) throw new Stage7Error('No Haux connection origin is configured for this tenant', 409);
  const secret = await readHauxHookSecret(tenant);
  if (!secret) throw new Stage7Error('The Haux connection key cannot be read', 502);
  return { origin: config.hauxOrigin.replace(/\/+$/, ''), id: config.connectionId, secret };
}

async function callHaux(connection: Connection, path: string, body: Record<string, string>): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await httpRequest(`${connection.origin}/v1/connections/${encodeURIComponent(connection.id)}/user-auth/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${connection.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: interServiceTimeoutMs(),
    });
  } catch (err) {
    throw new Stage7Error('Could not reach Haux to report backend user authentication', 502, {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  let payload: Record<string, unknown> = {};
  try {
    const value: unknown = await response.json();
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) payload = value as Record<string, unknown>;
  } catch {
    if (response.ok) throw new Stage7Error('Haux returned an invalid user authentication response', 502);
  }
  if (!response.ok) {
    const status = [401, 409, 422].includes(response.status) ? response.status : 502;
    throw new Stage7Error('Haux refused the backend user authentication request', status, { upstreamStatus: response.status });
  }
  return payload;
}

function reportBody(record: AuthRecord, state: UserAuthState, now: number): Record<string, string> {
  const previousValid = record.state === state && record.observedAt &&
    (state !== 'signed-in' || (record.expiresAt && Date.parse(record.expiresAt) - now > 15 * 60 * 1000));
  const observedAt = previousValid ? record.observedAt! : new Date(now).toISOString();
  const expiresAt = state === 'signed-in'
    ? (previousValid ? record.expiresAt : new Date(Math.min(now + HOUR, record.sessionExpiresAt)).toISOString())
    : undefined;
  return { binding: record.binding, state, observedAt, ...(expiresAt ? { expiresAt } : {}) };
}

async function report(connection: Connection, record: AuthRecord, state: UserAuthState, now = Date.now()): Promise<void> {
  const body = reportBody(record, state, now);
  const result = await callHaux(connection, 'state', body);
  if (result.state !== state || typeof result.observedAt !== 'string' || !Number.isFinite(Date.parse(result.observedAt))) {
    throw new Stage7Error('Haux returned an invalid user authentication state', 502);
  }
  record.state = state;
  record.observedAt = result.observedAt;
  record.expiresAt = state === 'signed-in' && typeof result.expiresAt === 'string' ? result.expiresAt : undefined;
  if (state === 'signed-in' && (!record.expiresAt || !Number.isFinite(Date.parse(record.expiresAt)))) {
    record.expiresAt = body.expiresAt;
  }
}

export async function reportHauxUserAuth(
  tenant: string, user: string, binding: string, action: 'session' | 'logout', sessionExpiresAt: number,
): Promise<void> {
  if (sessionExpiresAt <= Date.now()) throw new Stage7Error('A verified stage7 user session is required', 401);
  const connection = await connectionFor(tenant);
  if (records().some((record) =>
    hasBinding(record, binding) &&
    (record.tenant !== tenant || record.user !== user || record.connection !== connection.id))) {
    throw new Stage7Error('This Haux binding is associated with another backend user', 403);
  }
  let record = findRecord(tenant, user, connection.id, binding);
  if (!record) {
    record = { tenant, user, connection: connection.id, binding, aliases: [binding],
      bindingExpiresAt: Date.now() + BINDING_TTL, renewAt: Date.now() + BINDING_TTL - DAY, sessionExpiresAt };
  }
  if (action === 'session') record.sessionExpiresAt = sessionExpiresAt;
  await report(connection, record, action === 'session' ? 'signed-in' : 'signed-out');
  save(record);
}

export async function logoutHauxUser(tenant: string, user: string): Promise<void> {
  let failure: unknown;
  for (const record of records().filter((entry) => entry.tenant === tenant && entry.user === user && entry.state === 'signed-in')) {
    try {
      const connection = await connectionFor(tenant);
      if (connection.id !== record.connection) continue;
      await report(connection, record, 'signed-out');
      save(record);
    } catch (err) {
      failure ??= err;
    }
  }
  if (failure) throw failure;
}

async function renew(connection: Connection, record: AuthRecord): Promise<void> {
  const result = await callHaux(connection, 'binding/renew', { binding: record.binding });
  if (!validHauxBinding(result.binding) || typeof result.expiresAt !== 'string' || !Number.isFinite(Date.parse(result.expiresAt))) {
    throw new Stage7Error('Haux returned an invalid renewed binding', 502);
  }
  if (result.binding !== record.binding) {
    record.aliasExpiries ??= {};
    record.aliasExpiries[record.binding] = record.bindingExpiresAt;
    record.aliases.push(result.binding);
  }
  record.binding = result.binding;
  record.bindingExpiresAt = Date.parse(result.expiresAt);
  record.renewAt = Date.now() + Math.max(0, record.bindingExpiresAt - Date.now() - DAY);
}

/** Called by the service timer; a closed browser frame never stops signed-in refreshes. */
export async function refreshHauxUserAuth(now = Date.now()): Promise<void> {
  for (const record of records()) {
    if (record.state !== 'signed-in' || record.bindingExpiresAt <= now) continue;
    const expiredSession = record.sessionExpiresAt <= now;
    const expiresAt = record.expiresAt ? Date.parse(record.expiresAt) : undefined;
    const reportDue = expiresAt !== undefined && expiresAt - now <= 15 * 60 * 1000 && expiresAt !== record.sessionExpiresAt;
    if (!expiredSession && record.renewAt > now && !reportDue) continue;
    try {
      const connection = await connectionFor(record.tenant);
      if (connection.id !== record.connection) continue;
      if (record.renewAt <= now) await renew(connection, record);
      if (expiredSession) {
        await report(connection, record, 'signed-out', now);
      } else if (reportDue) {
        await report(connection, record, 'signed-in', now);
      }
      save(record);
    } catch (err) {
      logger.warn({ tenantId: record.tenant, userId: record.user, err: err instanceof Error ? err.message : String(err) },
        'Could not refresh Haux backend user authentication');
    }
  }
}

export function startHauxUserAuthRefresh(): NodeJS.Timeout {
  const refresh = () => { void refreshHauxUserAuth().catch((err) => {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Could not scan Haux user authentication records');
  }); };
  refresh();
  const timer = setInterval(refresh, 5 * 60 * 1000);
  timer.unref();
  return timer;
}
