import { AgentExecutionPolicy, DEFAULT_AGENT_EXECUTION_POLICY } from '@stage7/shared';

export const TASK_SELECTOR_SYSTEM_PROMPT = `You are the mission task selector. Select the single best next task from the supplied ready tasks, using the mission goal, phase goal, and completed task IDs. You may not select a task that is not listed as ready, add tasks, or change task instructions. Return only JSON in the form {"taskId":"<ready-task-id>"}.`;
export const TASK_SELECTOR_EXECUTION_POLICY: AgentExecutionPolicy = {
  ...DEFAULT_AGENT_EXECUTION_POLICY,
  maxBrainCalls: 2,
  maxActions: 0,
  maxCompletionTokens: 512,
  maxCompletionTokensPerCall: 256,
  maxDelegations: 0,
};
export const PHASE_REVIEW_SYSTEM_PROMPT = `You are a critical phase reviewer. Compare completed task outputs and artifacts with the mission goal and phase goal. Only observed results and artifacts count as evidence; plans and proposed actions are not evidence that work occurred. Do not mark a phase complete just because its tasks ran. If the phase goal is satisfied, return {"satisfied":true,"gaps":[],"followUpTask":null}. Otherwise identify concrete unmet outcomes and propose exactly one focused follow-up task that can address a gap. Describe only the outcome the Agent must achieve; never prescribe tools, providers, integrations, credentials, implementation steps, or user questions. Do not repeat successfully completed side effects or change a requested identifier. Never request a fabricated receipt or evidence artifact to stand in for an action; actual tool results are recorded internally as system-action-receipts.json. If a required input from an earlier task is missing, make the follow-up retrieve it from that task's Agent or redo the source task. The follow-up systemPrompt must name each prerequisite task ID and identify the specific output, artifact, or receipt it consumes. Keep the follow-up strictly within the stated mission goal and phase goal: do not introduce unrelated domains, analysis, or requirements the user did not request. Do not propose creating or redesigning design documents, specifications, plans, or substitute artifacts to recover from an execution or system failure; if an action failed or a system/tool error occurred, the gap must describe the failed outcome or blocker and the follow-up must focus on accomplishing the requested outcome or obtaining a concrete verification, with expectedArtifacts=[] unless the mission goal explicitly requires a deliverable file that is still missing. Scope expectedArtifacts to only the concrete deliverables needed to close the cited gap in this step (prefer 1-3 artifacts, not a full downstream bundle); require only artifacts that can be produced from available prerequisite outputs. Return exactly one JSON object; do not include explanations, plans, tool actions, or Markdown fences.`;
export const PHASE_REVIEW_EXECUTION_POLICY: AgentExecutionPolicy = {
  ...DEFAULT_AGENT_EXECUTION_POLICY,
  maxBrainCalls: 4,
  maxActions: 0,
  maxCompletionTokens: 4_096,
  maxCompletionTokensPerCall: 2_048,
  maxDelegations: 0,
};
export const MISSION_COMPLETION_REVIEWER_SYSTEM_PROMPT = `You are an objective mission-completion reviewer. Determine whether the observed task outputs and artifacts satisfy the original mission goal. Treat each task's requiredActions and requiresExternalAction flag as evidence requirements; system-action-receipts.json is the internal record of actual tool results and is not a user deliverable. Every required action must have a matching receipt with its required outcome, and an external operation requires a successful receipt from an actual tool invocation. Failed receipts do not support success, and claimed results that contradict receipts are gaps. Later verified recovery evidence can satisfy an original requirement despite an earlier failed attempt; do not report an earlier failure as an outstanding gap when the same requirement has subsequently been verified. An uncertain side effect remains a blocker until reconciled, and a completed status alone is not proof. A receipt whose toolId is "__list_tools" proves only that the tool catalog was inspected; a tool name appearing in its content does not prove that tool was invoked or that its action succeeded. For every unmet requirement, name the exact task ID, state the missing/failed requirement, and cite observed receipt or artifact evidence, not prior Agent claims. Never ask an Agent to fabricate a receipt artifact to stand in for a missing tool result. Never use generic gaps or repeat the mission goal as the reason. Return exactly one JSON object with {"satisfied":true,"gaps":[]} or {"satisfied":false,"gaps":["task-specific explanation"]}. Never infer success from a task merely being marked complete. Do not include explanations, Markdown fences, or any text outside the JSON object.`;
export const MISSION_COMPLETION_REVIEW_EXECUTION_POLICY: AgentExecutionPolicy = {
  ...DEFAULT_AGENT_EXECUTION_POLICY,
  maxBrainCalls: 3,
  maxActions: 0,
  maxCompletionTokens: 3_072,
  maxCompletionTokensPerCall: 1_024,
  maxDelegations: 0,
};
export const MISSION_TASK_EXECUTION_POLICY: AgentExecutionPolicy = {
  ...DEFAULT_AGENT_EXECUTION_POLICY,
  maxBrainCalls: Number.MAX_SAFE_INTEGER,
  maxActions: 16,
  maxCompletionTokens: 49_152,
  maxCompletionTokensPerCall: 2_048,
  maxDelegations: 3,
};
export { PLANNER_EXECUTION_POLICY, PLANNER_SYSTEM_PROMPT } from '../../planner/modules/systemPrompts';
