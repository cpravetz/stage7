import type { AssistantWorkflow } from '../../adk/workflow-common';
import type {
  AssistantWorkspace,
  RuntimeWorkflow,
  RuntimeWorkflowAction,
  WorkflowState,
} from '../../types';
import { getAllowedTransitionsFor } from './transitions';

export function mapWorkflowSkills(workflow: AssistantWorkflow): RuntimeWorkflowAction[] {
  return workflow.skills.map((skill) => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    type: skill.type,
    confirmBeforeSend: skill.confirmBeforeSend,
    isSkill: skill.isSkill,
    available: true,
    actionLabel: skill.actionLabel || skill.manifest?.actionLabel as string | undefined,
  }));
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

export function deriveNextStep(
  workflow: AssistantWorkflow,
  workflowState: WorkflowState,
  allowedTransitions: WorkflowState[],
): string | undefined {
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

/**
 * Build a runtime-visible workflow snapshot for a workspace.
 * Integrates workspace identity, the assistant's skills, available/next
 * actions, workflow state, and next step into a single runtime object.
 */
export function buildRuntimeWorkflow(
  ws: AssistantWorkspace,
  workflow: AssistantWorkflow,
  executionId?: string,
): RuntimeWorkflow {
  const allowedTransitions = getAllowedTransitionsFor(ws.workflowState);
  const nextActions = deriveNextActions(workflow, ws.workflowState);
  const nextStep = deriveNextStep(workflow, ws.workflowState, allowedTransitions);

  return {
    executionId: executionId || `runtime_${ws.workspaceId}`,
    workspaceId: ws.workspaceId,
    assistantId: ws.assistant,
    assistant: ws.assistant,
    productObject: ws.productObject,
    flow: workflow.flow,
    skills: mapWorkflowSkills(workflow),
    workflowState: ws.workflowState,
    nextActions,
    allowedTransitions,
    stateHistory: ws.stateHistory,
    approvalHistory: ws.approvalHistory,
    executionHistory: ws.executionHistory,
    lastResultId: ws.lastResultId,
    context: {
      assistant: ws.assistant,
      productObject: ws.productObject,
      workspaceId: ws.workspaceId,
    },
    nextStep,
    generatedAt: new Date().toISOString(),
  };
}
