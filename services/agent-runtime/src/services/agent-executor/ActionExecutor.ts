import type { AgentDefinition, AgentToolPolicy } from '../../types'
import type { BrainClient } from './BrainClient'
import type { CapabilityResolver } from './CapabilityResolver'
import type { SystemToolClient } from './SystemToolClient'
import { ASK_USER_MARKER, CREATE_TOOL_ACTION, DELEGATE_ACTION, LIST_TOOLS_ACTION, isAskUserTool } from './constants'
import { delegateSubtask } from './delegation'
import { findTool, searchTools } from './toolCatalog'
import type { AgentAction, AgentExecutionContext, ToolDescriptor, ToolResult } from './types'

/**
 * Executes one action proposed by the Brain: the built-in pseudo-tools
 * (`__list_tools`, `__create_tool`, `__delegate`, `__ASK_USER__`) or a registered system tool.
 */
export class ActionExecutor {
  constructor(
    private readonly brain: BrainClient,
    private readonly resolver: CapabilityResolver,
    private readonly systemTools: SystemToolClient,
  ) {}

  async execute(
    action: AgentAction,
    tools: ToolDescriptor[],
    definition: AgentDefinition,
    context: AgentExecutionContext,
    toolPolicy: AgentToolPolicy,
    requestId?: string,
  ): Promise<ToolResult> {
    if (action.tool === LIST_TOOLS_ACTION) {
      return searchTools(tools, action.args.query)
    }
    if (action.tool === CREATE_TOOL_ACTION) {
      if (toolPolicy.mode === 'allowlist') {
        await this.brain.reportComplaint(
          requestId,
          'Agent action validation failed: tool creation was requested under a policy that forbids tool creation.',
          context.missionId,
        )
        return {
          isError: true,
          content: 'Tool creation is disabled for Agents with an allowlist policy. Ask the user to authorize an approved provider (a permission decision); do not ask them to configure or install tools.',
          outcome: 'denied',
        }
      }
      return this.resolver.createTool(action.args, context, definition.id)
    }
    if (action.tool === DELEGATE_ACTION) {
      return delegateSubtask(action.args, context)
    }

    if (isAskUserTool(action.tool)) {
      const question = typeof action.args?.question === 'string' ? action.args.question.trim() : ''
      if (!question) {
        await this.brain.reportComplaint(
          requestId,
          'Agent action validation failed: __ask_user was missing args.question, so no user-facing question was created.',
          context.missionId,
        )
        return {
          isError: true,
          outcome: 'failure',
          content: 'The Agent proposed an ask-user action without a specific question. Name the exact missing factual value or authorization and why it is required; do not interrupt the user.',
        }
      }
      return {
        isError: false,
        outcome: 'question_asked',
        content: `${ASK_USER_MARKER}${JSON.stringify({
          kind: typeof action.args?.kind === 'string' ? action.args.kind : 'literal_fact',
          question,
        })}`,
      }
    }

    const tool = findTool(tools, action.tool)
    if (!tool) return this.handleUnknownTool(action, definition, context, toolPolicy, requestId)
    return this.systemTools.run(tool, action, definition, context, requestId)
  }

  /** The requested tool is not in the visible catalog: deny it, or try to resolve the missing capability. */
  private async handleUnknownTool(
    action: AgentAction,
    definition: AgentDefinition,
    context: AgentExecutionContext,
    toolPolicy: AgentToolPolicy,
    requestId?: string,
  ): Promise<ToolResult> {
    if (toolPolicy.mode === 'allowlist' && !definition.tools.includes(action.tool)) {
      await this.brain.reportComplaint(
        requestId,
        `Agent action validation failed: requested tool '${action.tool}' is outside the Agent allowlist.`,
        context.missionId,
      )
      return {
        isError: true,
        content: `Tool '${action.tool}' is not in this Agent's allowed tool set.`,
        outcome: 'denied',
      }
    }
    await this.brain.reportComplaint(
      requestId,
      `Agent action validation failed: requested tool '${action.tool}' is absent from the live tool catalog.`,
      context.missionId,
    )
    const requestedTool = typeof action.tool === 'string' && action.tool.trim().length > 0 ? action.tool.trim() : 'the requested capability'
    return {
      isError: true,
      content: `Tool '${requestedTool}' is not in the live system catalog.${toolPolicy.mode === 'allowlist' ? ' It cannot be resolved under the current allowlist policy.' : ''}`,
      outcome: 'failure',
    }
  }
}
