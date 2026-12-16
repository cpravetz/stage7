import type {
  PermissionDecision,
  PermissionRequest,
  ToolPermissionGrant,
  ToolPermissionDenial,
} from '../../types/mcp-discovery';

export interface PersistedPermissionDecision {
  requestId: string;
  decision: PermissionDecision;
  request: PermissionRequest;
  grant?: ToolPermissionGrant;
  denial?: ToolPermissionDenial;
  reason?: string;
}
