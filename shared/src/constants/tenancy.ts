/**
 * Default tenant for paths that do not carry an explicit tenant id.
 *
 * Entity-memory slots are keyed by sha256(tenantId\0assistantId\0entityId), so
 * every writer and reader that falls back to a default must fall back to the
 * SAME default — extraction under one tenant and execution under another would
 * strand the memories in a slot nobody reads. Import this constant rather than
 * repeating a literal.
 */
export const DEFAULT_TENANT_ID = 'system';

/**
 * Tenant stamp marking a deployment-shared record: visible to every tenant.
 *
 * Must stay equal to DEFAULT_TENANT_ID — seeding and service writers stamp
 * records with this tenant, and scoped readers (AssistantLoader, knowledge
 * retrieval) treat a record carrying it as shared. Import this rather than
 * repeating the literal, so the stamp and the visibility rule cannot drift.
 */
export const SYSTEM_TENANT_ID = 'system';

/**
 * Whether a record stamped `recordTenantId` is visible to a caller scoped to
 * `callerTenantId`.
 *
 * An unscoped caller (no verified tenant — a service caller) sees everything;
 * so does a record with no tenant. A record carrying the shared system tenant
 * (the seeded catalog, which f8c1331 stated "remains shared") is visible to
 * every tenant. Any other record is visible only to its own tenant.
 */
export function tenantVisible(recordTenantId?: string, callerTenantId?: string): boolean {
  if (!callerTenantId || !recordTenantId) return true;
  if (recordTenantId === SYSTEM_TENANT_ID) return true;
  return recordTenantId === callerTenantId;
}
