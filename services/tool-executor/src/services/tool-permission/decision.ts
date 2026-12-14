import { randomUUID } from 'crypto';
import { logger } from '@stage7/shared';
import { toolGrantStore } from '../ToolGrantStore';
import { toolAuditLog } from '../ToolAuditLog';
import { mcpLibrarySourceRegistry } from '../MCPLibrarySourceRegistry';
import { writePermissionDecision, removePendingRequest } from './persistence';
import { getPermissionRequest } from './request';
import { defaultScopeFor } from './policy';
import type {
  MCPToolCandidate,
  PermissionDecision,
  PermissionScope,
  ToolPermissionGrant,
  ToolPermissionDenial,
} from '../../types/mcp-discovery';

/**
 * Decide a permission request: grant or deny (§5).
 *
 * Grant scope is validated against the available scopes offered. The default
 * is the narrowest scope that completes the task; broader scopes are an
 * explicit choice.
 */
export function decidePermission(
  requestId: string,
  decision: PermissionDecision,
  opts: {
    scope?: PermissionScope;
    decidedBy: string;
    expiryDays?: number;
  },
): { decision: PermissionDecision; grant?: ToolPermissionGrant; denial?: ToolPermissionDenial; reason?: string } {
  const request = getPermissionRequest(requestId);
  if (!request) {
    return { decision: 'denied', reason: 'Permission request not found or expired' };
  }

  const { candidate } = request;
  const scope = opts.scope ?? request.defaultScope;
  if (!request.availableScopes.includes(scope)) {
    return {
      decision: 'denied',
      reason: `Requested scope '${scope}' is not available for this tool. Available: ${request.availableScopes.join(', ')}`,
    };
  }

  if (decision === 'denied') {
    const denial: ToolPermissionDenial = {
      id: `denial_${randomUUID()}`,
      toolId: candidate.id,
      toolName: candidate.name,
      sourceId: candidate.sourceId,
      neededCapability: candidate.neededCapability,
      deniedBy: opts.decidedBy,
      deniedAt: new Date(),
      scopeRequested: scope,
    };
    toolGrantStore.saveDenial(denial);

    toolAuditLog.record({
      type: 'permission.denied',
      message: `Permission denied for tool "${candidate.name}" — capability: ${candidate.neededCapability}`,
      toolId: candidate.id,
      toolName: candidate.name,
      sourceId: candidate.sourceId,
      actor: opts.decidedBy,
      scope,
      dataClasses: candidate.dataClasses,
      sideEffectClass: candidate.sideEffectClass,
      tier: candidate.tier,
      definitionHash: candidate.definitionHash,
      metadata: { denialId: denial.id, scopeRequested: scope },
    });

    writePermissionDecision({ requestId, decision, request, denial });
    removePendingRequest(requestId);
    logger.info({ requestId, toolId: candidate.id, decidedBy: opts.decidedBy }, 'Permission denied');

    return { decision: 'denied', denial };
  }

  // Granted.
  const tierPolicy = mcpLibrarySourceRegistry.allSources().find((s) => s.id === candidate.sourceId);
  const defaultExpiryDays = tierPolicy?.tier === 'curated' ? undefined : 90; // broad scopes expire by default (§9)
  const expiresAt = opts.expiryDays !== undefined ? new Date(Date.now() + opts.expiryDays * 24 * 60 * 60 * 1000)
    : defaultExpiryDays !== undefined ? new Date(Date.now() + defaultExpiryDays * 24 * 60 * 60 * 1000)
    : undefined;

  const grant: ToolPermissionGrant = {
    id: `grant_${randomUUID()}`,
    toolId: candidate.id,
    toolName: candidate.name,
    sourceId: candidate.sourceId,
    tier: candidate.tier,
    sideEffectClass: candidate.sideEffectClass,
    dataClasses: candidate.dataClasses,
    credentials: candidate.credentials,
    scope,
    grantedBy: opts.decidedBy,
    grantedAt: new Date(),
    expiresAt,
    definitionHash: candidate.definitionHash,
    publisher: candidate.publisher,
    revoked: false,
    callCount: 0,
  };
  toolGrantStore.saveGrant(grant);

  toolAuditLog.record({
    type: 'permission.granted',
    message: `Permission granted for tool "${candidate.name}" (scope: ${scope}) — capability: ${candidate.neededCapability}`,
    toolId: candidate.id,
    toolName: candidate.name,
    sourceId: candidate.sourceId,
    actor: opts.decidedBy,
    scope,
    dataClasses: candidate.dataClasses,
    sideEffectClass: candidate.sideEffectClass,
    tier: candidate.tier,
    definitionHash: candidate.definitionHash,
    metadata: { grantId: grant.id, expiresAt: grant.expiresAt?.toISOString(), preApproved: candidate.preApproved },
  });

  writePermissionDecision({ requestId, decision, request, grant });
  removePendingRequest(requestId);
  logger.info({ requestId, grantId: grant.id, toolId: candidate.id, scope }, 'Permission granted');

  return { decision: 'granted', grant };
}

/**
 * Pre-approve a curated tool without a user prompt (§4.3 "No consent fatigue").
 * Returns the grant that was applied, or undefined if the tier is not
 * user-approvable / pre-approved.
 */
export function preApprove(
  candidate: MCPToolCandidate,
  opts: { decidedBy: string; scope?: PermissionScope; expiryDays?: number },
): ToolPermissionGrant | undefined {
  if (!candidate.preApproved) return undefined;

  const source = mcpLibrarySourceRegistry.get(candidate.sourceId);
  // Only curated tiers are pre-approved by default (§4.3, §5).
  if (!source || source.tier !== 'curated') return undefined;

  const scope = opts.scope ?? defaultScopeFor(candidate);
  const defaultExpiryDays = 90; // curated broad grants expire by default (§9)
  const expiresAt = opts.expiryDays !== undefined
    ? new Date(Date.now() + opts.expiryDays * 24 * 60 * 60 * 1000)
    : new Date(Date.now() + defaultExpiryDays * 24 * 60 * 60 * 1000);

  const grant: ToolPermissionGrant = {
    id: `grant_${randomUUID()}`,
    toolId: candidate.id,
    toolName: candidate.name,
    sourceId: candidate.sourceId,
    tier: candidate.tier,
    sideEffectClass: candidate.sideEffectClass,
    dataClasses: candidate.dataClasses,
    credentials: candidate.credentials,
    scope,
    grantedBy: opts.decidedBy,
    grantedAt: new Date(),
    expiresAt,
    definitionHash: candidate.definitionHash,
    publisher: candidate.publisher,
    revoked: false,
    callCount: 0,
  };
  toolGrantStore.saveGrant(grant);

  toolAuditLog.record({
    type: 'permission.pre_approved',
    message: `Curated tool "${candidate.name}" pre-approved (scope: ${scope}) — capability: ${candidate.neededCapability}`,
    toolId: candidate.id,
    toolName: candidate.name,
    sourceId: candidate.sourceId,
    actor: opts.decidedBy,
    scope,
    dataClasses: candidate.dataClasses,
    sideEffectClass: candidate.sideEffectClass,
    tier: candidate.tier,
    definitionHash: candidate.definitionHash,
    metadata: { grantId: grant.id, expiresAt: grant.expiresAt?.toISOString() },
  });

  logger.info({ grantId: grant.id, toolId: candidate.id, scope }, 'Curated tool pre-approved');

  return grant;
}
