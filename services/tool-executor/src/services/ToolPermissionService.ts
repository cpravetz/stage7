/**
 * Tool permission service (§4).
 *
 * Generates stage7-written permission requests, handles grant/deny decisions
 * with scopes, remembers denials, and applies org policy pre-approval so the
 * user is not prompted for pre-approved curated tools.
 *
 * Granting a tool means the agent may use it; it does not waive approval of
 * high-impact actions (§4.4).
 *
 * Slim facade over services/tool-permission/*. All behavior and named exports
 * are preserved; implementation moved to focused modules there.
 */

export type { PersistedPermissionDecision } from './tool-permission/types';
export { getPersistedPermissionDecision } from './tool-permission/persistence';
export { savePendingRequest, removePendingRequest } from './tool-permission/persistence';
export { defaultScopeFor } from './tool-permission/policy';
export { buildPermissionRequest, getPermissionRequest } from './tool-permission/request';
export { decidePermission, preApprove } from './tool-permission/decision';
export { findDenial, listActiveGrants, listAllGrants, revokeGrant } from './tool-permission/grants';
export {
  sideEffectClassLabel,
  whereItRunsLabel,
  trustTierLabel,
  credentialsLabel,
  renderPermissionPrompt,
} from './tool-permission/prompt';
