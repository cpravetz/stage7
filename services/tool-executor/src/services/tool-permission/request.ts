import { randomUUID } from 'crypto';
import { logger } from '@stage7/shared';
import { toolAuditLog } from '../ToolAuditLog';
import { defaultScopeFor } from './policy';
import { savePendingRequest, removePendingRequest, readPersistedRequests } from './persistence';
import type { MCPToolCandidate, PermissionRequest, PermissionScope } from '../../types/mcp-discovery';

const DEFAULT_REQUEST_TTL_MS = 10 * 60 * 1000; // 10 minutes

export function buildPermissionRequest(
  candidate: MCPToolCandidate,
  opts: { defaultScope?: PermissionScope; availableScopes?: PermissionScope[]; ttlMs?: number; actor?: string },
): PermissionRequest {
  const defaultScope = opts.defaultScope ?? defaultScopeFor(candidate);
  const availableScopes = opts.availableScopes ?? [defaultScope, 'assistant', 'all_agents'];
  const id = `perm_${randomUUID()}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + (opts.ttlMs ?? DEFAULT_REQUEST_TTL_MS));

  const request: PermissionRequest = {
    id,
    neededCapability: candidate.neededCapability,
    triggeringTask: candidate.triggeringTask,
    candidate,
    sideEffectClass: candidate.sideEffectClass,
    dataClasses: candidate.dataClasses,
    credentials: candidate.credentials,
    defaultScope,
    availableScopes: availableScopes.filter((s) => ['task', 'assistant', 'all_agents'].includes(s)),
    preApproved: candidate.preApproved,
    createdAt: now,
    expiresAt,
  };

  savePendingRequest(request);

  toolAuditLog.record({
    type: 'permission.requested',
    message: `Permission requested for tool "${candidate.name}" (${candidate.sourceName}) — capability: ${candidate.neededCapability}`,
    toolId: candidate.id,
    toolName: candidate.name,
    sourceId: candidate.sourceId,
    actor: opts.actor,
    scope: defaultScope,
    dataClasses: candidate.dataClasses,
    sideEffectClass: candidate.sideEffectClass,
    tier: candidate.tier,
    definitionHash: candidate.definitionHash,
    metadata: { requestId: id, preApproved: candidate.preApproved, defaultScope },
  });

  logger.info({ requestId: id, toolId: candidate.id, tier: candidate.tier }, 'Permission request issued');

  return request;
}

/**
 * Get a pending permission request by id, or undefined if it has expired or
 * been decided.
 */
export function getPermissionRequest(requestId: string): PermissionRequest | undefined {
  const request = readPersistedRequests().find((candidate) => candidate.id === requestId);
  if (!request) return undefined;
  const now = new Date();
  if (request.expiresAt && now > request.expiresAt) {
    removePendingRequest(requestId);
    return undefined;
  }
  return request;
}
