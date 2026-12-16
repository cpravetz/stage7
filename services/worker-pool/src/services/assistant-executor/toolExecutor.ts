import {
  MCPToolCall,
  MCPToolResult,
  STAGE7_USER_HEADER,
  httpRequest,
  llmCallTimeoutMs,
  logger,
  parseSpendLimitRefusalPayload,
} from '@stage7/shared';
import type { AssistantLoader } from '../AssistantLoader';
import {
  completedOrErrorResult,
  parseJsonBody,
  statusErrorResult,
  textToolResult,
  thrownToolResult,
} from './responseParsing';
import type { ToolExecutorResultBody } from './responseParsing';

/**
 * The settings saved against an assistant's tool binding, if any.
 *
 * `config` on the binding is what the Skill settings tab writes; the executor
 * expects the same values as `externalConfig`, so they are looked up here rather
 * than at each call site.
 */
export function bindingConfig(
  loader: AssistantLoader | undefined,
  assistantId: string | undefined,
  toolName: string,
): Record<string, unknown> | undefined {
  if (!assistantId) return undefined;
  try {
    const definition = loader?.get(assistantId);
    const binding = definition?.tools?.find((t) => t.name === toolName);
    const config = (binding as { config?: Record<string, unknown>; externalConfig?: Record<string, unknown> } | undefined)?.config
      ?? (binding as { externalConfig?: Record<string, unknown> } | undefined)?.externalConfig;
    return config && Object.keys(config).length > 0 ? config : undefined;
  } catch (err) {
    logger.warn({ assistantId, toolName, err }, 'Could not resolve skill settings for tool call');
    return undefined;
  }
}

function buildToolHeaders(toolName: string, assistantId?: string, userId?: string): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (assistantId) headers['X-Assistant-Id'] = assistantId;
  // The acting user rides the same gateway-stamped header the direct path
  // uses (OD-25 D1, review F2): tool-executor scopes the run's storage to
  // it and never trusts a body value. A chat-driven run with no verified
  // binding fails closed to the ownerless scope — never invent an owner.
  if (userId) {
    headers[STAGE7_USER_HEADER] = userId;
  } else {
    logger.warn(
      { toolName, assistantId },
      'Chat-driven skill run has no verified user binding; executing ownerless (users/_system)',
    );
  }
  return headers;
}

async function handleExecuteToolResponse(response: Response): Promise<MCPToolResult> {
  if (response.status === 428) {
    const data = await response.json() as { error?: string; request?: any };
    return textToolResult(
      `CREDENTIAL_REQUIRED: ${data.error || 'Missing credentials'}\nRequired: ${data.request?.missingCredentials?.map((m: any) => m.label || m.key).join(', ') || 'unknown'}`,
      { isError: true },
    );
  }

  if (response.status === 429) {
    // Preserve the spend-limit refusal contract the tool-executor now
    // forwards from the Brain (OD-5 finding B): surface it as spendRefusal
    // so the tools/execute route can answer 429 and the frontend's
    // limit-reached notice fires. A malformed body is not a refusal.
    // Read the body once: a buffered Response can be consumed a single time.
    const text = await response.text();
    const refusal = parseSpendLimitRefusalPayload(parseJsonBody(text));
    if (refusal) {
      return textToolResult(
        `LLM spending limit reached: ${refusal.spent} of ${refusal.limit} USD spent this ${refusal.period}`,
        { isError: true, spendRefusal: refusal },
      );
    }
    return statusErrorResult(response.status, text);
  }

  if (!response.ok) {
    return statusErrorResult(response.status, await response.text());
  }

  const result = await response.json() as ToolExecutorResultBody;
  return completedOrErrorResult(result);
}

async function handleCredentialToolResponse(response: Response): Promise<MCPToolResult> {
  if (!response.ok) {
    return statusErrorResult(response.status, await response.text());
  }
  const result = await response.json() as ToolExecutorResultBody & { request?: any };
  return completedOrErrorResult(result);
}

export async function executeToolCall(
  toolExecutorUrl: string,
  loader: AssistantLoader | undefined,
  tool: MCPToolCall,
  assistantId?: string,
  workspaceId?: string,
  userId?: string,
): Promise<MCPToolResult> {
  logger.info({ toolName: tool.name, arguments: tool.arguments, workspaceId, ...(userId ? { userId } : {}) }, 'Tool execution requested');

  try {
    const headers = buildToolHeaders(tool.name, assistantId, userId);
    // The Skill's settings are stored against the assistant's tool binding, but
    // until now nothing sent them, so the executor built the Skill with empty
    // configuration and every handler read its defaults.
    const config = bindingConfig(loader, assistantId, tool.name);
    const response = await httpRequest(`${toolExecutorUrl}/api/tool-executor/tools/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: `tool-${Date.now()}`,
        name: tool.name,
        type: 'mcp',
        manifest: {},
        input: tool.arguments || {},
        workspaceId,
        assistantId,
        ...(config ? { externalConfig: config } : {}),
      }),
      // A skill execution may transit an LLM completion, so it needs the long ceiling.
      timeoutMs: llmCallTimeoutMs(),
    });
    return handleExecuteToolResponse(response);
  } catch (error) {
    logger.error({ toolName: tool.name, error: error instanceof Error ? error.message : String(error) }, 'Tool execution threw');
    return thrownToolResult(error);
  }
}

export async function provideCredentials(
  toolExecutorUrl: string,
  toolName: string,
  arguments_: Record<string, unknown>,
  credentials: Record<string, string>,
  storeInVault = false,
  vaultSecretId?: string,
): Promise<MCPToolResult> {
  logger.info({ toolName, arguments: arguments_, credentialsProvided: Object.keys(credentials).length }, 'Providing credentials for tool');

  try {
    const response = await httpRequest(`${toolExecutorUrl}/api/tool-executor/tools/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: `tool-${Date.now()}`,
        name: toolName,
        type: 'mcp',
        manifest: {},
        input: arguments_ || {},
        credentials,
        storeInVault,
        vaultSecretId,
      }),
      timeoutMs: llmCallTimeoutMs(),
    });
    return handleCredentialToolResponse(response);
  } catch (error) {
    logger.error({ toolName, error: error instanceof Error ? error.message : String(error) }, 'Tool execution with credentials threw');
    return thrownToolResult(error);
  }
}
