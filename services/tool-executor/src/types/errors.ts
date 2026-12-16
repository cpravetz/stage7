import { Stage7Error } from '@stage7/shared';
import type { ApprovalSummary } from './approval';
import type { CredentialRequest } from './credentials';
import type { Tool } from './tool';

export class CredentialRequiredError extends Error {
  readonly request: CredentialRequest;

  constructor(request: CredentialRequest) {
    super(request.message);
    this.name = 'CredentialRequiredError';
    this.request = request;
  }
}

export class ConfirmationRequiredError extends Error {
  readonly toolId: string;
  readonly toolName: string;
  readonly summary?: ApprovalSummary;

  constructor(tool: Tool, summary?: ApprovalSummary) {
    super(`Tool "${tool.name}" requires explicit confirmation before execution`);
    this.name = 'ConfirmationRequiredError';
    this.toolId = tool.id;
    this.toolName = tool.name;
    this.summary = summary;
  }
}

export class CrossObjectHandoffError extends Error {
  readonly activeContext: string;
  readonly currentContext: string;
  readonly toolId: string;
  readonly handoffId?: string;

  constructor(activeContext: string, currentContext: string, toolId: string, handoffId?: string) {
    super(`Cross-object handoff rejected: active context "${activeContext}" does not match current context "${currentContext}"`);
    this.name = 'CrossObjectHandoffError';
    this.activeContext = activeContext;
    this.currentContext = currentContext;
    this.toolId = toolId;
    this.handoffId = handoffId;
  }
}

/**
 * Thrown by the Tool Executor when no registered tool can satisfy a
 * capability and the MCP Tool Executive has issued a permission request.
 * The caller presents the request to the user; on grant, the tool is
 * integrated automatically and the execution can be retried.
 */
export class MCPToolDiscoveryRequiredError extends Stage7Error {
  readonly toolId: string;
  readonly toolName: string;
  readonly capability: string;
  readonly permissionRequest: import('./mcp-discovery').PermissionRequest;
  readonly candidate?: import('./mcp-discovery').MCPToolCandidate;

  constructor(tool: Tool, permissionRequest: import('./mcp-discovery').PermissionRequest, candidate?: import('./mcp-discovery').MCPToolCandidate) {
    super(`No registered tool provides capability "${permissionRequest.neededCapability}". Permission required to discover and integrate an MCP tool.`, 202);
    this.name = 'MCPToolDiscoveryRequiredError';
    this.toolId = tool.id;
    this.toolName = tool.name;
    this.capability = permissionRequest.neededCapability;
    this.permissionRequest = permissionRequest;
    this.candidate = candidate;
  }

  // Lazy require: ToolPermissionService imports types from this module, so a
  // static import of renderPermissionPrompt would create a cycle.
  toJson(): any {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { renderPermissionPrompt } = require('../services/ToolPermissionService');
    return {
      success: false as const,
      error: this.message,
      permissionRequired: true,
      toolId: this.toolId,
      toolName: this.toolName,
      capability: this.capability,
      request: this.permissionRequest,
      prompt: renderPermissionPrompt(this.permissionRequest),
      candidate: this.candidate,
      statusCode: this.statusCode,
    };
  }
}
