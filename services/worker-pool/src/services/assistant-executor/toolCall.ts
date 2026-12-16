import type { MCPToolCall, MCPToolResult } from '@stage7/shared';

export function parseToolCall(content: string): MCPToolCall | null {
  if (!content.startsWith('{')) return null;
  const match = content.match(/\{"tool":"([^"]+)","args":(\{[\s\S]*\})\}/);
  if (!match) return null;
  try {
    return { name: match[1], arguments: JSON.parse(match[2]) };
  } catch {
    return null;
  }
}

export function toolResultText(toolResult: MCPToolResult): string {
  return toolResult.content.map((c) => c.text || c.error || '').join('\n');
}

export function buildToolFeedback(toolName: string, isError: boolean | undefined, resultText: string): string {
  return isError
    ? `The tool "${toolName}" returned an error:\n${resultText}\nCorrect your approach, retry with fixed arguments, or produce a final answer.`
    : `Tool "${toolName}" returned:\n${resultText}\nContinue working toward the task. If you have everything needed, give your final answer WITHOUT a tool call.`;
}

/** Tracks consecutive identical tool calls so the reasoning loop can stop. */
export class RepeatedToolCallTracker {
  private lastToolCall: { name: string; args: string } | null = null;
  private consecutiveSame = 0;
  lastToolResultText: string | null = null;

  /** Records a call; returns true once the same call repeats past the limit. */
  record(toolCall: MCPToolCall): boolean {
    const sig = `${toolCall.name}:${JSON.stringify(toolCall.arguments)}`;
    if (this.lastToolCall && sig === `${this.lastToolCall.name}:${this.lastToolCall.args}`) {
      this.consecutiveSame++;
      return this.consecutiveSame >= 3;
    }
    this.lastToolCall = { name: toolCall.name, args: JSON.stringify(toolCall.arguments) };
    this.consecutiveSame = 0;
    return false;
  }
}
