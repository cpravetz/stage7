import {
  AssistantDefinition,
  AssistantExecutionResult,
  MCPToolCall,
  MCPToolResult,
  logger,
} from '@stage7/shared';
import type { KnowledgeService } from '../KnowledgeService';
import { callBrain } from './brain';
import { loadKnowledgeBlocks } from './knowledgePrompt';
import { sanitizeContext } from './sanitize';
import { buildSystemPrompt } from './systemPrompt';
import {
  RepeatedToolCallTracker,
  buildToolFeedback,
  parseToolCall,
  toolResultText,
} from './toolCall';

export interface AssistantExecutionHost {
  knowledge: KnowledgeService;
  executeToolCall: (
    tool: MCPToolCall,
    assistantId?: string,
    workspaceId?: string,
    userId?: string,
  ) => Promise<MCPToolResult>;
}

export async function runAssistantExecution(
  host: AssistantExecutionHost,
  definition: AssistantDefinition,
  prompt: string,
  context?: Record<string, unknown>,
  userId?: string,
): Promise<AssistantExecutionResult> {
  const start = Date.now();
  logger.info(
    { assistantId: definition.id, promptLength: prompt.length, ...(userId ? { userId } : {}) },
    'Assistant execution started',
  );

  const knowledgeBlocks = await loadKnowledgeBlocks(host.knowledge, definition, prompt);
  const systemPrompt = buildSystemPrompt(definition, context, knowledgeBlocks);

  const maxIterations = Math.max(1, Number(definition.metadata?.maxIterations) || 8);
  const conversation: Array<{ role: string; content: string }> = [{ role: 'user', content: prompt }];
  let tokensUsed = 0;
  const tracker = new RepeatedToolCallTracker();

  for (let i = 0; i < maxIterations; i++) {
    const brainRes = await callBrain(definition, systemPrompt, conversation);
    if (!brainRes.ok) {
      return {
        assistantId: definition.id,
        success: false,
        error: brainRes.error,
        ...(brainRes.spendRefusal ? { spendRefusal: brainRes.spendRefusal } : {}),
        tokensUsed,
        durationMs: Date.now() - start,
      };
    }
    tokensUsed += brainRes.tokensUsed || 0;
    const content = (brainRes.content || '').trim();

    const toolCall = parseToolCall(content);
    if (toolCall) {
      if (tracker.record(toolCall)) {
        logger.warn(
          { assistantId: definition.id, toolName: toolCall.name, iterations: i + 1 },
          'Repeated identical tool call; stopping reasoning loop',
        );
        return {
          assistantId: definition.id,
          success: true,
          output: tracker.lastToolResultText ?? content,
          tokensUsed,
          durationMs: Date.now() - start,
        };
      }

      logger.info(
        { assistantId: definition.id, toolName: toolCall.name, args: sanitizeContext(toolCall.arguments) },
        'Assistant requested tool execution',
      );
      const toolResult = await host.executeToolCall(toolCall, definition.id, undefined, userId);
      tracker.lastToolResultText = toolResultText(toolResult);
      const feedback = buildToolFeedback(toolCall.name, toolResult.isError, tracker.lastToolResultText);

      conversation.push({ role: 'assistant', content: `Tool call: ${content}` });
      conversation.push({ role: 'user', content: feedback });
      continue;
    }

    return {
      assistantId: definition.id,
      success: true,
      output: content,
      tokensUsed,
      durationMs: Date.now() - start,
    };
  }

  return {
    assistantId: definition.id,
    success: true,
    output: tracker.lastToolResultText ?? prompt,
    tokensUsed,
    durationMs: Date.now() - start,
  };
}
