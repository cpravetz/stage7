import type { Tool } from '../../types';
import type { MCPClient, MCPHTTPClient } from '../MCPClient';

export interface MCPExternalConfig {
  mcpServerId?: string;
  mcpToolName?: string;
}

export interface MCPExecutorOptions {
  tool: Tool;
  input: Record<string, unknown>;
  mcpClients: Map<string, MCPClient | MCPHTTPClient>;
  manifest: Record<string, unknown> | undefined;
  externalConfig: MCPExternalConfig | undefined;
}

/**
 * MCP dispatch. Returns null when no server id resolves, so the caller falls
 * through to the manifest-keyed/discovery path exactly as the inline case did.
 */
export async function executeMCPTool(options: MCPExecutorOptions): Promise<Record<string, unknown> | null> {
  const { tool, input, mcpClients, manifest, externalConfig } = options;

  // The Executive pipeline (ToolIntegrator) registers integrated MCP
  // tools with the server id in `manifest.mcpSourceId` /
  // `externalConfig.mcpServerId`; the legacy registerMCPServer() shape
  // keeps it in `manifest.server`. One execution path for both.
  const serverId = (manifest?.server as string | undefined)
    ?? (manifest?.mcpSourceId as string | undefined)
    ?? externalConfig?.mcpServerId;
  if (!serverId) return null;

  // Facade tools: one stage7 tool fronts several MCP tools on the same
  // server, selected by an input field (`mcpToolNameField`). The manifest
  // allowlist (`mcpTools`) is the read-only/write boundary — an operation
  // outside it never reaches the server. Executive-integrated tools keep
  // the externalConfig name; the field selector only applies when the
  // manifest declares it.
  const allowedTools = Array.isArray(manifest?.mcpTools)
    ? (manifest?.mcpTools as unknown[]).filter((t): t is string => typeof t === 'string')
    : undefined;
  const nameField = typeof manifest?.mcpToolNameField === 'string' ? manifest.mcpToolNameField : undefined;
  let mcpToolName = externalConfig?.mcpToolName ?? tool.name;
  let callArgs = input;
  if (nameField) {
    const selected = input[nameField];
    if (typeof selected !== 'string' || selected.length === 0) {
      return { output: { error: `MCP tool '${tool.name}' requires '${nameField}' to name the operation (${allowedTools ? allowedTools.join(', ') : 'see manifest'})` } };
    }
    if (allowedTools && !allowedTools.includes(selected)) {
      return { output: { error: `Operation '${selected}' is not allowed for MCP tool '${tool.name}'. Allowed: ${allowedTools.join(', ')}` } };
    }
    mcpToolName = selected;
    // The selector names the MCP tool; the server would reject it as an
    // unknown argument, so it is stripped from the call.
    const { [nameField]: _selector, ...rest } = input;
    callArgs = rest;
  } else if (allowedTools && !allowedTools.includes(mcpToolName)) {
    return { output: { error: `MCP tool '${mcpToolName}' is not allowed for tool '${tool.name}'. Allowed: ${allowedTools.join(', ')}` } };
  }
  const client = mcpClients.get(serverId);
  if (!client) {
    return { output: { error: `MCP server '${serverId}' not configured. Register it via registerMCPServer().` } };
  }

  try {
    const result = await client.callTool(mcpToolName, callArgs);
    return {
      content: result.content,
      isError: result.isError,
    };
  } catch (err) {
    return { error: `MCP tool execution failed: ${(err as Error).message}` };
  }
}
