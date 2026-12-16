import type { MCPToolResult, SpendLimitRefusalPayload } from '@stage7/shared';

/** Parses a response body as JSON; anything unparseable is not a refusal. */
export function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export interface ToolExecutorResultBody {
  status: string;
  output?: Record<string, unknown>;
  error?: string;
}

export function textToolResult(
  text: string,
  options: { isError?: boolean; spendRefusal?: SpendLimitRefusalPayload } = {},
): MCPToolResult {
  return {
    content: [{ type: 'text', text }],
    ...(options.isError ? { isError: true } : {}),
    ...(options.spendRefusal ? { spendRefusal: options.spendRefusal } : {}),
  };
}

export function statusErrorResult(status: number, text: string): MCPToolResult {
  return textToolResult(`Tool executor returned ${status}: ${text.slice(0, 200)}`, { isError: true });
}

export function completedOrErrorResult(result: ToolExecutorResultBody): MCPToolResult {
  if (result.status === 'completed' && result.output) {
    return textToolResult(JSON.stringify(result.output, null, 2));
  }
  return textToolResult(result.error || 'Tool execution returned no output', { isError: true });
}

export function thrownToolResult(error: unknown): MCPToolResult {
  return textToolResult(error instanceof Error ? error.message : String(error), { isError: true });
}
