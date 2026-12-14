import type { AssistantDefinition } from '@stage7/shared';
import type { KnowledgePromptBlocks } from './knowledgePrompt';
import { sanitizeContext } from './sanitize';

function buildContextBlock(context?: Record<string, unknown>): string {
  return context && Object.keys(context).length > 0
    ? `\n\nRuntime Context:\n${JSON.stringify(sanitizeContext(context), null, 2)}`
    : '';
}

function buildTransactionBlock(definition: AssistantDefinition): string {
  return definition.transactionGuidance && definition.transactionGuidance.length > 0
    ? `\n\nTransaction Guidance:\n${definition.transactionGuidance.map((g) => `- ${g}`).join('\n')}`
    : '';
}

function buildToolsContext(definition: AssistantDefinition): string {
  return definition.tools?.length
    ? `\n\nAvailable tools:\n${definition.tools.map((t) => `- ${t.name}: ${t.description}`).join('\n')}\n\nTo use a tool, respond with ONLY a JSON object in this exact format:\n{"tool":"tool-name","args":{...}}`
    : '\n\nNo tools are available. Answer directly.';
}

export function buildSystemPrompt(
  definition: AssistantDefinition,
  context: Record<string, unknown> | undefined,
  blocks: KnowledgePromptBlocks,
): string {
  const contextBlock = buildContextBlock(context);
  const transactionBlock = buildTransactionBlock(definition);
  const toolsContext = buildToolsContext(definition);
  return `${definition.systemPrompt}${contextBlock}${blocks.knowledgeBlock}${blocks.lessonsBlock}${transactionBlock}${toolsContext}`;
}
