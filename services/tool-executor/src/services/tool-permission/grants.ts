import { logger } from '@stage7/shared';
import { toolGrantStore } from '../ToolGrantStore';
import { toolAuditLog } from '../ToolAuditLog';
import type { ToolPermissionGrant, ToolPermissionDenial } from '../../types/mcp-discovery';

/**
 * Check whether a remembered denial exists for a tool + capability (§5 denial
 * path). A denial is remembered so the same tool is not asked again for the
 * same need.
 */
export function findDenial(toolId: string, neededCapability: string): ToolPermissionDenial | undefined {
  return toolGrantStore.findDenial(toolId, neededCapability);
}

/**
 * List all active grants (visibility: a single list of granted tools per user
 * and per assistant, showing scope, tier, and recent use §9).
 */
export function listActiveGrants(): ToolPermissionGrant[] {
  return toolGrantStore.activeGrants();
}

/**
 * All grants including revoked, for revocation UI.
 */
export function listAllGrants(): ToolPermissionGrant[] {
  return toolGrantStore.listGrants();
}

/**
 * Revoke a grant (§9). Revocation removes the tool from the registry
 * immediately (handled by the integrator/executive) and releases its
 * credentials.
 */
export function revokeGrant(grantId: string, revokedBy: string): boolean {
  const grant = toolGrantStore.getGrant(grantId);
  if (!grant) return false;
  const revoked = toolGrantStore.revokeGrant(grantId, revokedBy);
  if (revoked) {
    toolAuditLog.record({
      type: 'tool.revoked',
      message: `Grant revoked for tool "${grant.toolName}" (${grant.scope})`,
      toolId: grant.toolId,
      toolName: grant.toolName,
      sourceId: grant.sourceId,
      actor: revokedBy,
      scope: grant.scope,
      sideEffectClass: grant.sideEffectClass,
      tier: grant.tier,
      definitionHash: grant.definitionHash,
      metadata: { revokedBy },
    });
    logger.info({ grantId, toolId: grant.toolId, revokedBy }, 'Grant revoked');
  }
  return revoked;
}
