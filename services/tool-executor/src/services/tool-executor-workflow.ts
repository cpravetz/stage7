import type { RuntimeWorkflow, RuntimeWorkflowAction, WorkflowState } from '../types';
import type { AssistantWorkflow } from '../adk/workflow-common';
import type { AssistantWorkspaceManager } from '../services/AssistantWorkspaceManager';
import type { ToolExecutorConfig, ToolExecutorState } from './tool-executor-config';

export interface BuildRuntimeWorkflowParams {
  executionId: string;
  workflow: AssistantWorkflow;
  workspaceId?: string;
  assistantId?: string;
  context?: Record<string, unknown>;
  lastResultId?: string;
}

/**
 * Dependencies the workflow-state functions operate on: the execution-state
 * and execution-context maps carried by ToolExecutorConfig/ToolExecutorState.
 * workspaceManager is part of that shape but is not used by these bodies.
 */
export interface WorkflowRuntimeDeps {
  executionStates: Map<string, WorkflowState>;
  executionContexts: Map<string, { workspaceId?: string; assistantId?: string; context?: Record<string, unknown> }>;
  workspaceManager?: AssistantWorkspaceManager | null;
}

type WorkflowDepsArg = ToolExecutorConfig | ToolExecutorState | WorkflowRuntimeDeps;

const defaultExecutionStates = new Map<string, WorkflowState>();
const defaultExecutionContexts: WorkflowRuntimeDeps['executionContexts'] = new Map();

// Both spec signatures (no deps argument, backed by the module-default maps
// above) and deps-first forms are supported. Existing callers pass
// ToolExecutorState, which is structurally a ToolExecutorConfig.
function isWorkflowDeps(value: unknown): value is WorkflowDepsArg {
  return typeof value === 'object' && value !== null && 'executionStates' in value;
}

function resolveWorkflowDeps(deps?: WorkflowDepsArg | null): WorkflowRuntimeDeps {
  if (deps && deps.executionStates) {
    return {
      executionStates: deps.executionStates,
      executionContexts: deps.executionContexts ?? defaultExecutionContexts,
      workspaceManager: deps.workspaceManager,
    };
  }
  return { executionStates: defaultExecutionStates, executionContexts: defaultExecutionContexts };
}

export const stateTransitions: Record<WorkflowState, WorkflowState[]> = {
  analysis: ['recommendation', 'rejected', 'waiting-on-user'],
  recommendation: ['draft', 'rejected', 'waiting-on-user'],
  draft: ['approved', 'rejected', 'waiting-on-user'],
  approved: ['executed', 'rejected', 'waiting-on-user'],
  executed: [],
  rejected: ['draft'],
  // A run paused on a clarification checkpoint (OD-35 D6). It is a resting
  // state: the answer resumes work as a fresh execution, and this one's
  // record keeps the question as its audit trail.
  'waiting-on-user': [],
};

export function setWorkflowState(executionId: string, state: WorkflowState): void;
export function setWorkflowState(deps: WorkflowDepsArg, executionId: string, state: WorkflowState): void;
export function setWorkflowState(
  depsOrExecutionId: WorkflowDepsArg | string,
  executionIdOrState: string | WorkflowState,
  maybeState?: WorkflowState,
): void {
  const hasDeps = isWorkflowDeps(depsOrExecutionId);
  const deps = resolveWorkflowDeps(hasDeps ? depsOrExecutionId : undefined);
  const executionId = (hasDeps ? executionIdOrState : depsOrExecutionId) as string;
  const state = (hasDeps ? maybeState : executionIdOrState) as WorkflowState;
  deps.executionStates.set(executionId, state);
}

export function getWorkflowState(executionId: string): WorkflowState | undefined;
export function getWorkflowState(deps: WorkflowDepsArg, executionId: string): WorkflowState | undefined;
export function getWorkflowState(
  depsOrExecutionId: WorkflowDepsArg | string,
  maybeExecutionId?: string,
): WorkflowState | undefined {
  const hasDeps = isWorkflowDeps(depsOrExecutionId);
  const deps = resolveWorkflowDeps(hasDeps ? depsOrExecutionId : undefined);
  const executionId = (hasDeps ? maybeExecutionId : depsOrExecutionId) as string;
  return deps.executionStates.get(executionId);
}

export function transitionTo(executionId: string, state: WorkflowState): boolean;
export function transitionTo(deps: WorkflowDepsArg, executionId: string, state: WorkflowState): boolean;
export function transitionTo(
  depsOrExecutionId: WorkflowDepsArg | string,
  executionIdOrState: string | WorkflowState,
  maybeState?: WorkflowState,
): boolean {
  const hasDeps = isWorkflowDeps(depsOrExecutionId);
  const deps = resolveWorkflowDeps(hasDeps ? depsOrExecutionId : undefined);
  const executionId = (hasDeps ? executionIdOrState : depsOrExecutionId) as string;
  const state = (hasDeps ? maybeState : executionIdOrState) as WorkflowState;
  const current = deps.executionStates.get(executionId);
  if (!current) {
    deps.executionStates.set(executionId, state);
    return true;
  }
  const allowed = stateTransitions[current];
  if (allowed && allowed.includes(state)) {
    deps.executionStates.set(executionId, state);
    return true;
  }
  return false;
}

/**
 * Build a runtime-visible workflow snapshot for an execution.
 * Includes assistant/workflow identity, active product object, current stage,
 * available/next actions, workflow state, and next step.
 */
export function buildRuntimeWorkflow(params: BuildRuntimeWorkflowParams): RuntimeWorkflow;
export function buildRuntimeWorkflow(deps: WorkflowDepsArg, params: BuildRuntimeWorkflowParams): RuntimeWorkflow;
export function buildRuntimeWorkflow(
  depsOrParams: WorkflowDepsArg | BuildRuntimeWorkflowParams,
  maybeParams?: BuildRuntimeWorkflowParams,
): RuntimeWorkflow {
  const hasDeps = isWorkflowDeps(depsOrParams);
  const deps = resolveWorkflowDeps(hasDeps ? depsOrParams : undefined);
  const params = (hasDeps ? maybeParams : depsOrParams) as BuildRuntimeWorkflowParams;
  const { executionId, workflow, workspaceId, assistantId, context, lastResultId } = params;
  const execState = deps.executionStates.get(executionId);
  const workflowState: WorkflowState = execState || 'analysis';
  const execContext = deps.executionContexts.get(executionId) || { workspaceId, assistantId, context };
  const effectiveContext = execContext.context || context || {};
  const skills: RuntimeWorkflowAction[] = workflow.skills.map((skill) => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    type: skill.type,
    confirmBeforeSend: skill.confirmBeforeSend,
    isSkill: skill.isSkill,
    available: true,
  }));

  const allowedTransitions = stateTransitions[workflowState] || [];
  const nextActions = deriveNextActions(workflow, workflowState);
  const nextStep = deriveNextStep(workflow, workflowState, allowedTransitions);

  return {
    executionId,
    workspaceId: execContext.workspaceId || workspaceId,
    assistantId: execContext.assistantId || assistantId,
    assistant: workflow.assistant,
    productObject: workflow.productObject,
    flow: workflow.flow,
    skills,
    workflowState,
    nextActions,
    allowedTransitions,
    stateHistory: [],
    approvalHistory: [],
    executionHistory: [],
    lastResultId: execContext.workspaceId ? undefined : lastResultId,
    context: { assistant: workflow.assistant, productObject: workflow.productObject, ...effectiveContext },
    nextStep,
    generatedAt: new Date().toISOString(),
  };
}

export function deriveNextActions(workflow: AssistantWorkflow, workflowState: WorkflowState): string[] {
  const actions: string[] = [];
  for (const skill of workflow.skills) {
    actions.push(skill.name);
  }
  if (workflowState !== 'executed' && workflowState !== 'rejected') {
    actions.push(`transition:${workflowState}`);
  }
  return actions;
}

export function deriveNextStep(workflow: AssistantWorkflow, workflowState: WorkflowState, allowedTransitions: WorkflowState[]): string | undefined {
  if (workflowState === 'executed') {
    return `Workflow complete for ${workflow.assistant}. Review results and close out.`;
  }
  if (workflowState === 'rejected') {
    return `Workflow rejected for ${workflow.assistant}. Resume from a prior revision to retry.`;
  }
  if (workflow.skills.length > 0) {
    return `Choose a skill for ${workflow.assistant}: ${workflow.skills.map((s) => s.name).join(', ')}`;
  }
  if (allowedTransitions.length > 0) {
    return `Advance workflow state from '${workflowState}' to one of: ${allowedTransitions.join(', ')}`;
  }
  return undefined;
}

export function getExecutionStates(): Map<string, WorkflowState>;
export function getExecutionStates(deps: WorkflowDepsArg): Map<string, WorkflowState>;
export function getExecutionStates(deps?: WorkflowDepsArg): Map<string, WorkflowState> {
  return new Map(resolveWorkflowDeps(deps).executionStates);
}

export function clearExecutionState(executionId: string): boolean;
export function clearExecutionState(deps: WorkflowDepsArg, executionId: string): boolean;
export function clearExecutionState(
  depsOrExecutionId: WorkflowDepsArg | string,
  maybeExecutionId?: string,
): boolean {
  const hasDeps = isWorkflowDeps(depsOrExecutionId);
  const deps = resolveWorkflowDeps(hasDeps ? depsOrExecutionId : undefined);
  const executionId = (hasDeps ? maybeExecutionId : depsOrExecutionId) as string;
  return deps.executionStates.delete(executionId) && deps.executionContexts.delete(executionId);
}
