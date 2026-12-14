import type { ReasoningExecutor } from '../../executors/ReasoningExecutor';
import type { Tool } from '../../types';

export async function executeReasoningTool(
  tool: Tool,
  input: Record<string, unknown>,
  executor: ReasoningExecutor,
): Promise<Record<string, unknown>> {
  return executor.execute(tool, input);
}
