import { Request } from "express";
import { Stage7Error, diagnoseTokenWithAuthService } from "@stage7/shared";

/**
 * A verified tenant context, resolved from a bearer token the auth service
 * verified. The tenant is never taken from a bare query/body value: an
 * unauthenticated caller that names a tenant must not be able to read another
 * tenant's secrets (multi-tenancy).
 */
export interface AuthenticatedTenantContext {
  tenantId: string;
  /** Where the identity came from. Always the verified bearer token now. */
  source: "bearer";
  /** The verified subject (`sub`) of the token. */
  subject?: string;
  /** Token type: a user acts as itself; a service may designate a tenant. */
  tokenType: "user" | "service";
  /** Permission scopes carried by a service token (e.g. `vault:read`). */
  scopes: string[];
}

/**
 * Scopes that let a service token act on behalf of a designated tenant — the
 * internal credential-resolution path (tool-executor, executor sandbox) reads a
 * secret for the run's tenant while authenticating as itself. A user token can
 * never designate a tenant; it is scoped to its own.
 */
const SERVICE_TENANT_DESIGNATION_SCOPES = new Set([
  "vault:read",
  "vault:write",
  "vault:admin",
]);

function normalizeTenant(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

async function verifyBearerTenant(
  token: string,
): Promise<AuthenticatedTenantContext | undefined> {
  const result = await diagnoseTokenWithAuthService(token);
  const payload = result.payload;
  if (!payload) {
    // A bearer token that could not be checked because the auth service (or this
    // caller's own identity) is unavailable is an infrastructure failure, not a
    // rejected credential. Answering 401 there told callers to re-authenticate,
    // which is never what fixes a service-identity outage.
    if (result.failure === "auth_unavailable") {
      throw new Stage7Error(
        "The authentication service could not verify the presented token; retry once it is reachable.",
        503,
      );
    }
    return undefined;
  }
  const tenantId = normalizeTenant(payload.tenantId || payload.orgId);
  if (!tenantId) return undefined;
  return {
    tenantId,
    source: "bearer",
    subject: payload.sub,
    tokenType: payload.type === "service" ? "service" : "user",
    scopes: Array.isArray(payload.permissions) ? payload.permissions : [],
  };
}

/**
 * Resolve the tenant context from the verified bearer token. Query/body
 * `tenantId` values are deliberately NOT consulted here — they are claims, not
 * facts, and a caller with no verified identity must never be granted one. The
 * internal services that need to target a tenant present a service token with a
 * vault scope and pass the target tenant explicitly; `assertTenantMatch` applies
 * that rule (see below).
 */
export async function resolveTenantContext(
  req: Request,
): Promise<AuthenticatedTenantContext | undefined> {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) {
      const verified = await verifyBearerTenant(token);
      if (verified) return verified;
      // An invalid bearer must not grant access via spoofable headers/body.
      throw Stage7Error.unauthorized("Invalid or expired authentication token");
    }
  }
  // No bearer at all: no identity. A service-to-service caller must present the
  // token it mints; a bare request is anonymous and never scoped to a tenant.
  return undefined;
}

export async function requireTenantContext(
  req: Request,
): Promise<AuthenticatedTenantContext> {
  const context = await resolveTenantContext(req);
  if (!context) {
    throw Stage7Error.unauthorized("Authenticated tenant context is required");
  }
  return context;
}

/**
 * The tenant an operation resolves to. A requested tenant (query/body) is
 * honoured only when it matches the verified identity or the identity is a
 * service token holding a vault designation scope; otherwise it is a mismatch.
 */
export function assertTenantMatch(
  context: AuthenticatedTenantContext,
  requested: unknown,
): string {
  const tenantId = normalizeTenant(requested);
  if (!tenantId) return context.tenantId;
  if (!mayDesignateTenant(context)) {
    throw Stage7Error.forbidden("Tenant mismatch");
  }
  return tenantId;
}

/**
 * Whether this identity may target a tenant other than its own. A user token may
 * not — it is always scoped to its own tenant. A service token may only when it
 * carries a vault designation scope, which is the internal credential resolver's
 * identity, not an arbitrary service or caller.
 */
export function mayDesignateTenant(
  context: AuthenticatedTenantContext,
): boolean {
  if (context.tokenType !== "service") return false;
  return context.scopes.some((scope) =>
    SERVICE_TENANT_DESIGNATION_SCOPES.has(scope),
  );
}

/**
 * The tenant naming rule for a read path. A service token with a vault scope may
 * read any explicitly named tenant; every other identity reads only its own, and
 * a named tenant that disagrees is a 403 rather than a silent redirect.
 */
export function resolveRequestedTenant(
  context: AuthenticatedTenantContext,
  requested: unknown,
): string {
  const tenantId = normalizeTenant(requested);
  if (!tenantId || tenantId === context.tenantId) return context.tenantId;
  if (mayDesignateTenant(context)) return tenantId;
  throw Stage7Error.forbidden("Tenant mismatch");
}

export function defaultTenantForDiscovery(): string {
  return process.env.VAULT_DEFAULT_TENANT || "system";
}
