import { Tool } from '../types';
import { ReasoningExecutor } from '../executors/ReasoningExecutor';
import { DockerLocalDriver } from '../runners/DockerLocalDriver';
import type { SandboxExecutionDriver } from '../runners/SandboxExecutionDriver';
import { PluginGenerator } from './PluginGenerator';
import { ToolDiscovery } from './ToolDiscovery';
import type { MCPClient, MCPHTTPClient } from './MCPClient';
import type { ToolConfigResolver } from './ToolConfig';
import type { NestedExecutor, RuntimeExecutionContext, DispatchCredentials } from './tool-dispatcher/types';
import { healCodeToolViaBrain } from './tool-dispatcher/helpers';
import { executeCodeTool } from './tool-dispatcher/codeExecutor';
import { executeNativeTool, executeManifestKeyedNativeTool } from './tool-dispatcher/nativeExecutor';
import { executeMCPTool, type MCPExternalConfig } from './tool-dispatcher/mcpExecutor';
import { executeOpenAPITool } from './tool-dispatcher/openapiExecutor';
import { executeReasoningTool } from './tool-dispatcher/reasoningExecutor';
import { discoverAndRegisterTool, generatePluginForTool } from './tool-dispatcher/discoveryExecutor';

export type { NestedExecutor, RuntimeExecutionContext } from './tool-dispatcher/types';

/**
 * Turns a (tool, input, resolved credentials) triple into an actual execution:
 * native executor binding, sandboxed code (with LLM self-healing), OpenAPI / MCP /
 * reasoning tools, manifest-keyed native bindings, discovery, and plugin auto-generation.
 *
 * Holds no per-execution state. The registry and MCP client map are the executor's
 * own, shared by reference.
 */
export class ToolDispatcher {
  private reasoningExecutor = new ReasoningExecutor();
  private sandboxDriver: SandboxExecutionDriver = new DockerLocalDriver();
  private pluginGenerator = new PluginGenerator();
  private toolDiscovery = new ToolDiscovery();

  constructor(
    private readonly toolRegistry: Map<string, Tool> | null,
    private readonly mcpClients: Map<string, MCPClient | MCPHTTPClient>,
    private readonly config: ToolConfigResolver,
    private readonly nestedExecutor: NestedExecutor,
  ) {}

  async generatePlugin(request: {
    description: string;
    requirements?: string[];
    context?: Record<string, unknown>;
  }): Promise<{ success: boolean; tool?: Tool; error?: string }> {
    return generatePluginForTool(request, this.pluginGenerator);
  }

  async healCodeTool(
    tool: Tool,
    input: Record<string, unknown>,
    errorMessage: string,
  ): Promise<{ success: boolean; fixedSourceCode?: string; error?: string }> {
    return healCodeToolViaBrain(tool, input, errorMessage);
  }

  /**
   * MCP Tool Discovery hook (§3). When a tool is not registered, ask the MCP
   * Tool Executive to search approved MCP library sources. If a candidate
   * needs user permission, throw MCPToolDiscoveryRequiredError so the caller
   * can present the permission request. If pre-approved or already granted,
   * integrate and retry with the new tool. Otherwise fall through so the
   * existing dispatch fallback (plugin generation, discovery) still applies.
   */
  async dispatch(
    tool: Tool,
    input: Record<string, unknown>,
    credentials: DispatchCredentials,
    runtime?: RuntimeExecutionContext,
  ): Promise<Record<string, unknown>> {
    const { resolved } = credentials;
    const manifest = tool.manifest as Record<string, unknown> | undefined;
    const capabilities = Array.isArray(manifest?.capabilities) ? (manifest.capabilities as string[]) : [];
    // Evaluated before the switch: the mcp case below always returns when a
    // server id resolves, so after the switch TS narrows tool.type away from
    // 'mcp' and the original post-switch check would not compile there.
    const mcpMissingConfig = tool.type === 'mcp' && !manifest?.server && !!manifest?.configSchema;

    // === Explicit native executor binding (checked first) ===
    const executorKey = manifest?.executor as string | undefined;
    if (executorKey) {
      const nativeResult = await executeNativeTool(tool, input, resolved, manifest);
      if (!nativeResult.success) {
        return { output: { error: nativeResult.error } };
      }
      return {
        ...nativeResult.data,
        ...(nativeResult.durationMs !== undefined ? { durationMs: nativeResult.durationMs } : {}),
      };
    }

    // If no executorKey, fall through to code / MCP / manifest-keyed dispatch below
    if (tool.type === 'code' || manifest?.language) {
      return executeCodeTool(
        tool,
        input,
        credentials,
        runtime,
        this.nestedExecutor,
        this.sandboxDriver,
        (t, i) => this.config.resolveSkillConfig(t, i),
      );
    }

    switch (tool.type) {
      case 'openapi': {
        const openapiResult = await executeOpenAPITool({ tool, input, resolved, manifest });
        if (openapiResult) return openapiResult;
        break;
      }
      case 'mcp': {
        const mcpResult = await executeMCPTool({
          tool,
          input,
          mcpClients: this.mcpClients,
          manifest,
          externalConfig: tool.externalConfig as MCPExternalConfig | undefined,
        });
        if (mcpResult) return mcpResult;
        break;
      }
      case 'reasoning': {
        return executeReasoningTool(tool, input, this.reasoningExecutor);
      }
      default:
        break;
    }

    if (mcpMissingConfig) {
      return { output: { error: `MCP tool '${tool.name}' is missing MCP server configuration.` } };
    }

    // === Manifest-keyed native dispatch ===
    const manifestKeyedResult = await executeManifestKeyedNativeTool(tool, input, resolved, manifest, capabilities);
    if (manifestKeyedResult) {
      return manifestKeyedResult;
    }

    const discovered = await discoverAndRegisterTool({ tool, toolRegistry: this.toolRegistry, discovery: this.toolDiscovery });
    if (discovered) {
      return discovered;
    }

    // Plugin generation happens only on explicit request (generatePlugin —
    // routes/tools.ts); the dispatch path no longer silently asks the LLM to
    // invent a plugin for unmatched tools.

    const message = `Unsupported tool type: ${tool.type}. Register a real executor or MCP server for this tool.`;
    // Top-level `error` marks the execution failed for ToolExecutor.execute;
    // `output.error` keeps the dispatch-level failure shape callers read.
    return {
      error: message,
      output: { error: message },
      toolName: tool.name,
    };
  }

  setToolRegistry(registry: Map<string, Tool> | null): void {
    (this as any).toolRegistry = registry;
  }
}
