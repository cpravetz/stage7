import {
  BRAIN_MODEL_SELECTION_EXHAUSTED,
  BRAIN_MODEL_SELECTION_RETRY,
  BRAIN_ROUTING_SESSION_CONTEXT_KEY,
  Plan,
  Phase,
  Task,
  logger,
} from '@stage7/shared';
import { z } from 'zod';
import type { AgentApi } from '../AgentApi';
import type { BrainClient } from '../../brain/BrainClient';
import type { CompletedTaskSummary } from '../../types/workflow';
import {
  MAX_TASK_SELECTION_ATTEMPTS,
  type PromptTaskRequest,
  type TaskExecutionResult,
} from './agentTypes';
import {
  TASK_SELECTOR_EXECUTION_POLICY,
  TASK_SELECTOR_SYSTEM_PROMPT,
} from './systemPrompts';

export interface TaskSelectionContext {
  missionId: string;
  tenantId?: string;
  broadcast?: (event: { type: string; missionId: string; timestamp: number; data?: unknown }) => Promise<void>;
  agentToolPolicies?: Map<string, unknown>;
  entityId?: string;
  assistantId?: string;
  createdBy?: string;
  missionRetryCount?: number;
  agentApi?: AgentApi;
  brainClient?: BrainClient;
  getOrCreateAgent: (agentRole: string, systemPrompt: string) => Promise<string>;
  emitMonologue: (params: {
    agentRole: string;
    thought: string;
    text?: string;
    taskId?: string;
    phaseId?: string;
    kind?: string;
    data?: Record<string, unknown>;
  }) => Promise<void>;
  reportBrainComplaint: (requestId: string | undefined, reason: string) => Promise<void>;
  taskAgentMap?: Map<string, string>;
  executePromptTask?: (agentId: string, request: PromptTaskRequest) => Promise<TaskExecutionResult>;
}

export async function selectNextTask(
  missionGoal: string,
  plan: Plan,
  phase: Phase,
  completedTaskIds: string[],
  completedTaskSummaries: CompletedTaskSummary[] = [],
  context: TaskSelectionContext,
): Promise<Task> {
  const completed = new Set(completedTaskIds);
  const readyTasks = phase.tasks.filter((task) =>
    !completed.has(task.id)
    && (task.dependsOnTaskIds || []).every((dependencyId) => completed.has(dependencyId)),
  );
  if (readyTasks.length === 0) {
    throw new Error(`Mission task selector found no ready tasks in phase ${phase.id}`);
  }

  const completedInPhase = phase.tasks.filter((task) => completed.has(task.id)).length;
  const selectionIndex = completedInPhase + 1;
  const routingSessionId = `${context.missionId}:task-selection:${phase.id}:${selectionIndex}`;
  const agentId = await context.getOrCreateAgent('mission-director', TASK_SELECTOR_SYSTEM_PROMPT);
  const executePromptTask: (promptAgentId: string, request: PromptTaskRequest) => Promise<TaskExecutionResult> =
    context.executePromptTask ?? (async (_promptAgentId, request) => {
      if (!context.brainClient) {
        throw new Error('Task selection requires executePromptTask or brainClient in context');
      }
      const result = await context.brainClient.complete({
        prompt: request.prompt,
        systemPrompt: TASK_SELECTOR_SYSTEM_PROMPT,
        schema: z.unknown(),
        mode: 'select',
        requirements: {
          routingSessionId: typeof request.context?.[BRAIN_ROUTING_SESSION_CONTEXT_KEY] === 'string'
            ? request.context[BRAIN_ROUTING_SESSION_CONTEXT_KEY]
            : routingSessionId,
          missionId: context.missionId,
          attempt: typeof request.context?.selectionAttempt === 'number' ? request.context.selectionAttempt : 1,
          maxTokens: TASK_SELECTOR_EXECUTION_POLICY.maxCompletionTokensPerCall,
          ...(context.createdBy ? { userId: context.createdBy } : {}),
        },
      });
      return {
        output: typeof result.value === 'string' ? result.value : JSON.stringify(result.value) ?? '',
        artifacts: [],
        tokensUsed: result.tokensUsed ?? 0,
        requestId: result.requestId,
        model: result.model,
      };
    });
  await context.emitMonologue({
    agentRole: 'mission-director',
    phaseId: phase.id,
    thought: `Which task should run next in phase "${phase.name}"? ${readyTasks.length} task(s) are dependency-ready: ${readyTasks.map((t) => t.id).join(', ')}. I will ask the task selector to choose the single best next task using the mission goal, phase goal, and completed task outputs.`,
    text: `Selecting next task for phase "${phase.name}" from ${readyTasks.length} ready task(s).`,
    data: { readyTaskIds: readyTasks.map((t) => t.id) },
  });
  const selectionContext = JSON.stringify({
    missionGoal,
    planSummary: plan.summary,
    phase: { id: phase.id, name: phase.name, goal: phase.goal },
    completedTaskIds,
    completedTaskSummaries: completedTaskSummaries.slice(-10).map((summary) => ({
      taskId: summary.taskId,
      output: summary.output.slice(0, 1_200),
      artifactNames: summary.artifactNames.slice(0, 20),
      artifacts: (summary.artifacts || []).map((a: any) => ({ name: a.name, type: a.type, content: (a.content || '').split(/\n\s*\n/)[0].split(/\s+/).slice(0, 100).join(' ') })),
    })),
    readyTasks: readyTasks.map(({ id, title, description, agentRole }) => ({
      id,
      title,
      description,
      agentRole,
    })),
  });
  let previousResponse = '';
  let validationIssue = '';

  for (let attempt = 1; attempt <= MAX_TASK_SELECTION_ATTEMPTS; attempt++) {
    const repair = attempt === 1
      ? ''
      : `\n\nYour previous response was rejected: ${validationIssue}\nPrevious response: ${previousResponse.slice(0, 2_000)}\nReturn a corrected JSON object selecting one of the currently ready task IDs.`;
    let output: string;
    let responseRequestId: string | undefined;
    try {
      const result = await executePromptTask(agentId, {
        taskId: `${context.missionId}:${phase.id}:selector-${selectionIndex}:attempt-${attempt}`,
        type: 'task-selection',
        prompt: `Select the next task for this mission phase.\n\n${selectionContext}${repair}`,
        phaseId: phase.id,
        context: {
          selectionAttempt: attempt,
          [BRAIN_ROUTING_SESSION_CONTEXT_KEY]: routingSessionId,
        },
        executionPolicy: TASK_SELECTOR_EXECUTION_POLICY,
      });
      output = result.output;
      responseRequestId = result.requestId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        { missionId: context.missionId, phaseId: phase.id, attempt },
        'Task selection prompt task failed',
      );
      if (message.includes(BRAIN_MODEL_SELECTION_EXHAUSTED)) {
        throw new Error(`Unable to select the next task in phase ${phase.id}: Brain exhausted every eligible model. ${message}`, { cause: error });
      }
      if (message.includes(BRAIN_MODEL_SELECTION_RETRY)) {
        throw new Error(
          `Brain routing did not complete task selection in phase ${phase.id}; the Agent Runtime already exhausted its in-task routing retries. ${message}`,
          { cause: error },
        );
      }
      throw new Error(`Mission task selection failed in phase ${phase.id}: ${message}`, { cause: error });
    }

    previousResponse = output;
    try {
      const normalized = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const parsed = JSON.parse(normalized) as { taskId?: unknown };
      const selectedTask = typeof parsed.taskId === 'string'
        ? readyTasks.find((task) => task.id === parsed.taskId)
        : undefined;
      if (selectedTask) {
        await context.emitMonologue({
          agentRole: 'mission-director',
          phaseId: phase.id,
          thought: `Task selection complete. I chose "${selectedTask.id}" (${selectedTask.title}) to run next in phase "${phase.name}". The selector picked this task because it is dependency-ready and best advances the phase goal given the completed task outputs.`,
          text: `Selected task "${selectedTask.title}" to run next.`,
          data: { selectedTaskId: selectedTask.id, selectedTaskTitle: selectedTask.title },
        });
        return selectedTask;
      }
      validationIssue = 'taskId must identify one of the ready tasks provided';
    } catch (error) {
      validationIssue = `response must be valid JSON: ${error instanceof Error ? error.message : String(error)}`;
    }
    await context.reportBrainComplaint(
      responseRequestId,
      `Mission task-selection validation failed: ${validationIssue}`,
    );
  }
  logger.warn(
    { missionId: context.missionId, phaseId: phase.id },
    'Task selection exhausted validation attempts',
  );
  throw new Error(
    `Mission task selection could not return a ready task after ${MAX_TASK_SELECTION_ATTEMPTS} attempts. Last validation issue: ${validationIssue}`,
  );
}
