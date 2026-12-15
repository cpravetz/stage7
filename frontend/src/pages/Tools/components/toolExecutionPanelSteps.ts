import { sfClearReferenceCache, sfRunLandedStoreWrites } from '../../../components/SchemaFields';
import type { ExecutionHistoryEntry, ExecutionResult } from '../hooks/useToolExecution';
import type { Tool } from '../hooks/useTools';

const DEFAULT_SCHEMA: Record<string, unknown> = { type: 'object', properties: {} };

export interface ToolExecutionPanelState {
  schema: Record<string, unknown>;
  hasInputs: boolean;
  history: ExecutionHistoryEntry[];
  resultValue: unknown;
}

export function getToolExecutionPanelState(
  tool: Tool,
  executionHistory: ExecutionHistoryEntry[],
  executionResult: ExecutionResult | null,
): ToolExecutionPanelState {
  const schema = (tool.inputSchema || DEFAULT_SCHEMA) as Record<string, unknown>;
  const properties = schema.properties as Record<string, unknown> | undefined;
  return {
    schema,
    hasInputs: Boolean(properties && Object.keys(properties).length > 0),
    history: executionHistory.filter((entry) => !entry.toolId || entry.toolId === tool.id),
    resultValue: executionResult ? executionResult.output ?? executionResult : null,
  };
}

export async function executePanelTool(
  executeTool: (toolId: string, input: Record<string, unknown>) => Promise<ExecutionResult | null>,
  toolId: string,
  inputValues: Record<string, unknown>,
): Promise<void> {
  const result = await executeTool(toolId, inputValues);
  const output = result?.output as { storeWrites?: unknown } | undefined;
  if (sfRunLandedStoreWrites(output?.storeWrites)) {
    sfClearReferenceCache();
  }
}
