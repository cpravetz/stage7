import type { AgentExecutionPolicy, AgentToolPolicy } from '../../types'
import {
  ASK_USER_MARKER,
  CREATE_TOOL_ACTION,
  DELEGATE_ACTION,
  LIST_TOOLS_ACTION,
} from './constants'
import { describeTools } from './toolCatalog'
import type { ChatMessage, RequiredAction, ToolDescriptor } from './types'

// Turn labels like "Agent:"/"System:" read as a script the model continues, which makes it
// write both sides of the conversation. Use tagged turns and end with an explicit cue.
export function renderBrainTranscript(history: ChatMessage[]): string {
  const turns = history.map((message, index) => {
    if (index === 0 && message.role === 'user') return `<task>\n${message.content}\n</task>`
    return message.role === 'assistant'
      ? `<your_previous_reply>\n${message.content}\n</your_previous_reply>`
      : `<system_feedback>\n${message.content}\n</system_feedback>`
  })
  return `${turns.join('\n\n')}\n\nWrite only your next reply: one JSON action, or your final answer.`
}

export interface SystemPromptInput {
  /** The agent definition's own system prompt. */
  base: string
  /** The top-ranked tool descriptors to include in the prompt catalog. */
  tools: ToolDescriptor[]
  /** Total number of visible tools (may exceed tools.length when pre-filtered). */
  totalToolCount?: number
  requiredActions: RequiredAction[]
  requiresExternalAction: boolean
  delegationDepth: number
  maxDelegationDepth: number
  policy: AgentExecutionPolicy
  toolPolicy: AgentToolPolicy
  remainingBrainCalls: number
  remainingActions: number
  remainingCompletionTokens: number
  remainingDelegations: number
  tainted?: boolean
  taintReasons?: string[]
}

function delegationNote(input: SystemPromptInput, canTakeAction: boolean): string {
  return canTakeAction && input.delegationDepth < input.maxDelegationDepth && input.remainingDelegations > 0
    ? `You may delegate a bounded subtask with {"tool":"${DELEGATE_ACTION}","args":{"goal":"...","role":"...","systemPrompt":"..."}}. One delegation runs the child to completion and returns its completed result. Put the full subtask in that one request; do not delegate to discover an Agent ID or make a follow-up delegation just to retrieve its result.`
    : 'You may not delegate further in this execution.'
}

function catalogNote(input: SystemPromptInput, isTruncated: boolean): string {
  return isTruncated
    ? `Showing the ${input.tools.length} most relevant tools out of ${input.totalToolCount} available. Use {"tool":"${LIST_TOOLS_ACTION}","args":{"query":"<operation and input fields>"}} to find additional tools not listed here. A catalog search returning nothing for the operation is the answer: it is evidence the capability is missing, not a retry prompt. Do not search again with reworded queries; call ${CREATE_TOOL_ACTION} to create the capability.`
    : `Use {"tool":"${LIST_TOOLS_ACTION}","args":{"query":"<operation and input fields>"}} to search the catalog if no listed tool matches. A catalog search returning nothing for the operation is the answer: it is evidence the capability is missing, not a retry prompt. Do not search again with reworded queries; call ${CREATE_TOOL_ACTION} to create the capability.`
}

function controlActionsNote(canTakeAction: boolean): string[] {
  // The built-in pseudo-tools are handled by the executor and never appear in the
  // tool catalog, so a model told only "the catalog is authoritative" can conclude
  // the system has no tool-creation path at all and stall. State the control
  // actions explicitly and explain what a catalog miss means.
  return canTakeAction
    ? [
      `These control actions are always available and are NOT listed in the tool catalog: "${LIST_TOOLS_ACTION}" (search the catalog), "${CREATE_TOOL_ACTION}" (create and register a capability the catalog lacks), and "${DELEGATE_ACTION}" (delegate a subtask). Their absence from the catalog does not mean they are unsupported.`,
      `Prefer an existing tool that performs the exact operation. Call ${CREATE_TOOL_ACTION} when the catalog genuinely lacks the capability — for example the very first time a kind of operation is needed. Once a tool for it is registered, REUSE that tool on later tasks instead of creating another one; a capability that already exists is not a reason to create a duplicate.`,
    ]
    : []
}

function actionInstructions(input: SystemPromptInput, canTakeAction: boolean, isTruncated: boolean): string[] {
  if (!canTakeAction) {
    return [
      'No tool, tool-generation, or delegation actions are available in this execution. Do not invent, quote, or describe tool actions; return only the requested reasoning result or structured response.',
    ]
  }
  return [
    'To execute a registered system tool, respond with exactly one raw JSON object: {"tool":"<tool-id>","args":{...}}. Never quote, fence, nest, or describe a tool action; only a sole JSON action object is executed. Do not claim an action succeeded until you receive its result.',
    `Available system tools (${input.toolPolicy.mode === 'allowlist' ? 'restricted to this Agent allowlist' : 'ranked by relevance to your task'}): ${JSON.stringify(describeTools(input.tools))}`,
    catalogNote(input, isTruncated),
    'Prepare arguments from each tool’s inputSchema, configSchema and outputSchema. Tool configuration and stored credentials are supplied by the system, not by you: call the matching tool with the task inputs and the system will resolve configured secrets or request missing ones securely. Never request, invent or echo secret values. For inputs marked "x-stage7-secret": true, pass only an already-supplied vault:// reference, and never show a vault:// reference to the user.',
    'When a user identifies existing Vault secrets by name, preserve those names when requesting capability resolution and distinguish secret names from plaintext. Include other supplied configuration values in the capability requirements. Do not ask for values already supplied, and do not assume a tool supports a provider merely because its name is similar.',
    input.toolPolicy.mode === 'allowlist'
      ? 'Tool creation is disabled for this Agent. Request access to a registered tool if the allowed tools are insufficient.'
      : `If no available tool can satisfy a concrete capability need, proactively call ${CREATE_TOOL_ACTION} to create one: {"tool":"${CREATE_TOOL_ACTION}","args":{"description":"...","requirements":["..."]}}. Describe the capability and constraints, not implementation details. ToolExecutor checks registered native tools, discovers suitable MCP tools and handles their permission flow, then creates, validates, registers, and persists a reusable plugin only if no suitable tool can be used. Never write tool code yourself or claim resolution succeeded unless the returned tool is registered and available.`,
    'Select a tool only when its description and schemas show it performs the exact requested operation and can verify the outcome. Name similarity is not enough: drafting, queuing, storing, or recording a request is not a substitute for sending, publishing, submitting, or otherwise carrying out the requested action.',
    'Never pass a requested operation to a general-purpose tool that does not implement it (for example putting an SMS request into a file-write or search tool). A tool whose schema has no field for the operation cannot perform it; treat that as the capability being absent and call ' + CREATE_TOOL_ACTION + ' instead.',
  ]
}

function taintedNote(input: SystemPromptInput): string[] {
  return input.tainted
    ? [
      'TAINTED CONTEXT: some received content or outcome data may be untrusted. Prefer read-only verification and re-check every external effect before acting. Reconcile uncertain effects by observing the destination; do not repeat an uncertain side effect.',
      input.taintReasons?.length ? `Taint reasons: ${input.taintReasons.join('; ')}` : '',
    ].filter(Boolean)
    : []
}

export function buildSystemPrompt(input: SystemPromptInput): string {
  const { base, tools, totalToolCount, requiredActions, requiresExternalAction, policy } = input
  const { remainingBrainCalls, remainingActions, remainingCompletionTokens, remainingDelegations } = input
  const canTakeAction = remainingActions > 0
  const isTruncated = totalToolCount !== undefined && totalToolCount > tools.length
  return [
    base || 'You are an autonomous mission agent. Complete the assigned task and report what you did.',
    'You are a mission-scoped Agent, not the persistent domain Assistant. Use Brain and system tools as needed.',
    'The original mission goal is the scope of all tasks, actions, delegations, and capability requests. Use only steps necessary for that goal; never substitute a different operation or medium because it appears in a plan, tool catalog, or previous result. Preserve the requested operation and its constraints when describing a missing capability.',
    `Execution policy caps: ${policy.maxBrainCalls} Brain calls, ${policy.maxActions} tool/delegation actions, ${policy.maxCompletionTokens} total generated completion tokens, ${policy.maxCompletionTokensPerCall} tokens per completion, and ${policy.maxDelegations} delegated subtasks.`,
    `Remaining this execution: ${remainingBrainCalls} Brain calls, ${remainingActions} actions, ${remainingCompletionTokens} generated completion tokens, and ${remainingDelegations} delegations.`,
    ...(requiredActions.length > 0
      ? [`Required completed steps before finishing: ${JSON.stringify(requiredActions)}. Complete each required step and verify its actual result. For an expected denial, make the request even if it is not listed among available tools.`]
      : []),
    ...(requiresExternalAction
      ? ['This task requires an actual external operation. Do not treat tool discovery, tool creation, delegation, drafting, or a proposed action as completion evidence. Find the best existing tool in the catalog and execute it. If NO listed tool can perform this exact operation, you may call ' + CREATE_TOOL_ACTION + ' to create one — but only after searching the catalog. Never claim success without the operation completing.']
      : []),
    ...actionInstructions(input, canTakeAction, isTruncated),
    ...controlActionsNote(canTakeAction),
    delegationNote(input, canTakeAction),
    'Treat each system-tool result as authoritative. Report the returned value rather than recalculating or replacing it, and never claim a tool succeeded unless its actual result supports that claim.',
    'Create the assigned deliverables yourself using the mission context and available tools. Do not ask the user to write, create, or produce an artifact assigned to an agent. When asked for a recommendation or choice, compare candidates against the mission goals, constraints, and user context, then choose the strongest fit; if preferences are unstated, select a defensible default and state your assumptions. When a tool is named as failing or possibly unsuitable, inspect its live catalog entry, schemas, and recorded action results/errors; diagnose the evidence and try a suitable alternative or capability resolution when permitted. Never ask the user to diagnose a tool or decide whether to switch. Ask for input only when an essential fact cannot reasonably be inferred or explicit authorization is required.',
    'Preserve every user-supplied literal (recipient, identifier, message, amount) exactly. Act autonomously: take values from the mission, inspect the live catalog with ' + LIST_TOOLS_ACTION + ', try suitable tools, and use capability resolution to create a tool when none exists, before asking for help. If a tool needs configuration values from the user, ensure it is registered with the tool executor (so it appears on /tools with a complete manifest and configSchema) before asking — asking before registration leaves the user no way to find and configure the tool. Never invent user turns, never write action receipts yourself (the system records them), and do not repeat actions with uncertain side effects.',
    'Never ask the user to choose a tool, provider, implementation, or execution method. Compare available options against the mission objective and choose the strongest defensible default yourself. Ask only for a literal value that is indispensable and cannot be inferred, or explicit authorization/credentials that the runtime can request securely.',
    'Ask only as a last resort, for exactly one genuinely indispensable external fact or explicit authorization. Use structured JSON through the ask action: {"kind":"literal_fact","question":"..."} or {"kind":"authorization","question":"..."}. Never use kind "mission_choice" or ask the user to decide strategy, product, market, staffing, platform, tools, implementation, or another choice the mission assigns to the Agent. Never ask for API keys, tokens, passwords, or other secrets in a free-text question: create and register the tool, then execute it so Tool Executor can present a secure credential request for that specific tool. A missing runtime module is not a credential.',
    'Generated tools that need user-provided secrets must mark those input properties with "x-stage7-secret": true, "format": "password", and "writeOnly": true. The tool receives the plaintext only during execution; generated acceptance tests must use non-secret fixtures and must never request or embed real credentials.',
    'Tool errors are evidence; do not claim success when an action failed. Stop after the task is complete or explain a blocker.',
    ...taintedNote(input),
    'Your final answer must be plain prose or the requested deliverable content. Never return a tool manifest, plan, task object, action receipt, or any raw JSON object as your final answer: those are internal data, and a JSON reply is treated as an incomplete task.',
  ].join('\n\n')
}
