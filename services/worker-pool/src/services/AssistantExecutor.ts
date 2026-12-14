import {
  AssistantDefinition,
  AssistantExecutionResult,
  MCPToolCall,
  MCPToolResult,
} from '@stage7/shared';
import { KnowledgeService } from './KnowledgeService';
import type { AssistantLoader } from './AssistantLoader';
import { callBrain } from './assistant-executor/brain';
import { runAssistantExecution } from './assistant-executor/execution';
import { sanitizeContext } from './assistant-executor/sanitize';
import {
  bindingConfig,
  executeToolCall as executeToolCallRequest,
  provideCredentials as provideCredentialsRequest,
} from './assistant-executor/toolExecutor';
import { parseToolCall } from './assistant-executor/toolCall';
import type { BrainCallResult, ConversationMessage } from './assistant-executor/types';

export class AssistantExecutor {
  private toolExecutorUrl: string;

  constructor(private knowledge: KnowledgeService, private loader?: AssistantLoader) {
    this.toolExecutorUrl = process.env.TOOL_EXECUTOR_URL || 'http://tool-executor:3500';
  }

  private sanitizeContext(context: Record<string, unknown>): Record<string, unknown> {
    return sanitizeContext(context);
  }

  async execute(
    definition: AssistantDefinition,
    prompt: string,
    context?: Record<string, unknown>,
    userId?: string,
  ): Promise<AssistantExecutionResult> {
    return runAssistantExecution(
      {
        knowledge: this.knowledge,
        // Dispatch through this.executeToolCall so instance spies/stubs apply.
        executeToolCall: (tool, assistantId, workspaceId, toolUserId) =>
          this.executeToolCall(tool, assistantId, workspaceId, toolUserId),
      },
      definition,
      prompt,
      context,
      userId,
    );
  }

  private async callBrain(
    definition: AssistantDefinition,
    systemPrompt: string,
    conversation: ConversationMessage[],
  ): Promise<BrainCallResult> {
    return callBrain(definition, systemPrompt, conversation);
  }

  private parseToolCall(content: string): MCPToolCall | null {
    return parseToolCall(content);
  }

  private bindingConfig(assistantId: string | undefined, toolName: string): Record<string, unknown> | undefined {
    return bindingConfig(this.loader, assistantId, toolName);
  }

  async executeToolCall(
    tool: MCPToolCall,
    assistantId?: string,
    workspaceId?: string,
    userId?: string,
  ): Promise<MCPToolResult> {
    return executeToolCallRequest(this.toolExecutorUrl, this.loader, tool, assistantId, workspaceId, userId);
  }

  async provideCredentials(
    toolName: string,
    arguments_: Record<string, unknown>,
    credentials: Record<string, string>,
    storeInVault = false,
    vaultSecretId?: string,
  ): Promise<MCPToolResult> {
    return provideCredentialsRequest(
      this.toolExecutorUrl,
      toolName,
      arguments_,
      credentials,
      storeInVault,
      vaultSecretId,
    );
  }
}
