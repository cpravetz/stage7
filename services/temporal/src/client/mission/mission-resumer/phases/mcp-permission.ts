import { MissionPendingInteraction } from '../../../../types/workflow';

export interface McpPermissionDeps {
  httpRequest: typeof import('@stage7/shared').httpRequest;
  interServiceTimeoutMs: typeof import('@stage7/shared').interServiceTimeoutMs;
}

export interface McpPermissionContinuation {
  permissionDecision?: 'granted' | 'denied';
  permissionScope?: string;
}

export type HandleMcpPermissionFn = (
  pendingInteraction: MissionPendingInteraction,
  continuation: McpPermissionContinuation,
) => Promise<string>;

export function createMcpPermissionHandler(deps: McpPermissionDeps) {
  const { httpRequest, interServiceTimeoutMs } = deps;

  async function handleMcpPermission(
    pendingInteraction: MissionPendingInteraction,
    continuation: {
      permissionDecision?: 'granted' | 'denied';
      permissionScope?: string;
    },
  ): Promise<string> {
    const decision = continuation.permissionDecision;
    if (!decision || !pendingInteraction.requestId) {
      throw new Error('A permission decision is required for the pending MCP tool request');
    }
    if (continuation.permissionScope && !pendingInteraction.permission?.availableScopes.includes(continuation.permissionScope)) {
      throw new Error('The requested permission scope is not available for this tool');
    }
    const toolExecutorUrl = (process.env.TOOL_EXECUTOR_URL || 'http://tool-executor:3500').replace(/\/+$/, '');
    const response = await httpRequest(
      `${toolExecutorUrl}/api/tool-executor/mcp/permission/${encodeURIComponent(pendingInteraction.requestId)}/decide`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          decision,
          ...(continuation.permissionScope ? { scope: continuation.permissionScope } : {}),
          decidedBy: 'mission-user',
        }),
        timeoutMs: interServiceTimeoutMs(),
      },
    );
    const bodyText = await response.text();
    let decisionResult: { decision?: string; error?: string };
    try {
      decisionResult = JSON.parse(bodyText) as { decision?: string; error?: string };
    } catch {
      throw new Error(`Tool Executor returned an invalid permission decision response (${response.status})`);
    }
    const expectedStatus = decision === 'denied' ? response.status === 403 : response.ok;
    if (!expectedStatus || decisionResult.decision !== decision) {
      throw new Error(decisionResult.error || `Tool permission decision failed (${response.status})`);
    }
    return decision === 'granted'
      ? `The user granted permission for MCP tool "${pendingInteraction.permission?.toolName || 'the requested tool'}". Continue the task.`
      : `The user denied permission for MCP tool "${pendingInteraction.permission?.toolName || 'the requested tool'}". Do not use it; report the blocker or continue safely without it.`;
  }

  return { handleMcpPermission };
}
