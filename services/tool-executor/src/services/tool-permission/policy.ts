import type { MCPToolCandidate, PermissionScope } from '../../types/mcp-discovery';

/**
 * Narrowest scope that completes the task (§4.2 default).
 */
export function defaultScopeFor(candidate: MCPToolCandidate): PermissionScope {
  switch (candidate.tier) {
    case 'curated':
      return candidate.sideEffectClass === 'external_action' ? 'task' : 'assistant';
    case 'vetted_third_party':
      return candidate.sideEffectClass === 'read_only' ? 'assistant' : 'task';
    case 'unvetted':
      return 'task';
  }
}
