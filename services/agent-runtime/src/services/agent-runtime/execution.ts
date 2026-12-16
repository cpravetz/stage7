import { logger } from '@stage7/shared'
import { AgentDefinition, AgentExecutionPolicy, AgentState, AgentTask } from '../../types'
import {
  AgentExecutionCheckpoint,
  AgentExecutionResult,
} from '../AgentExecutor'
import {
  isPlainRecord,
  isTransientServiceError,
  readExecutionPolicy,
  sleep,
} from './policy'
import {
  SaveCheckpointFn,
  applyExecutionFailure,
  applyExecutionSuccess,
  buildSaveCheckpoint,
} from './executionOutcome'
import {
  MAX_TRANSIENT_RETRIES,
  TRANSIENT_RETRY_BASE_DELAY_MS,
  type AgentRuntimeContext,
} from './types'

interface PreparedExecution {
  agent: AgentDefinition
  task: AgentTask
  state: AgentState
}

type PrepareResult = { completed: AgentTask } | { ready: PreparedExecution }

async function resetStaleRunningTask(
  ctx: AgentRuntimeContext,
  agentId: string,
  task: AgentTask,
  state: AgentState,
): Promise<void> {
  logger.warn({ agentId, taskId: task.taskId }, 'Resuming a task left running by a previous Agent Runtime process')
  task.status = 'pending'
  delete task.error
  state.status = 'waiting'
  state.context = { ...state.context }
  delete state.context.currentTaskId
  delete state.context.activeTaskId
  await ctx.persistAgentState?.(state)
}

async function prepareExecution(
  ctx: AgentRuntimeContext,
  agentId: string,
  taskId: string,
): Promise<PrepareResult> {
  const agent = ctx.agents.get(agentId)
  if (!agent) throw new Error(`Agent ${agentId} not found`)
  const task = ctx.tasks.get(taskId)
  if (!task || task.agentId !== agentId) throw new Error(`Task ${taskId} not found for agent ${agentId}`)
  if (task.status === 'completed') return { completed: task }
  if (task.status === 'running' && ctx.activeExecutions.has(taskId)) {
    throw new Error(`Task ${taskId} is already running`)
  }

  const state = ctx.states.get(agentId)
  if (!state) throw new Error(`Agent ${agentId} has not been started`)
  if (task.status === 'running') {
    await resetStaleRunningTask(ctx, agentId, task, state)
  }
  ctx.activeExecutions.add(taskId)
  task.status = 'running'
  state.status = 'running'
  state.context = { ...state.context, currentTaskId: taskId, activeTaskId: taskId }
  delete state.context.lastError
  return { ready: { agent, task, state } }
}

interface RunWithRetriesOptions {
  missionId: string
  delegationDepth: number
  taskContext: Record<string, unknown>
  retryGuidance?: string
  executionPolicy?: AgentExecutionPolicy
  resumeCheckpoint?: AgentExecutionCheckpoint
  saveCheckpoint?: SaveCheckpointFn
}

async function runWithTransientRetries(
  ctx: AgentRuntimeContext,
  agent: AgentDefinition,
  task: AgentTask,
  options: RunWithRetriesOptions,
): Promise<AgentExecutionResult> {
  const { missionId, delegationDepth, taskContext, retryGuidance, executionPolicy, resumeCheckpoint, saveCheckpoint } = options
  let result: AgentExecutionResult | undefined
  let lastTransientError: unknown
  for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
    try {
      result = await ctx.executor.execute(agent, task, {
        missionId,
        delegationDepth,
        ...(typeof taskContext.userId === 'string' && taskContext.userId ? { userId: taskContext.userId } : {}),
        ...(retryGuidance ? { retryGuidance } : {}),
        ...(executionPolicy ? { executionPolicy } : {}),
        delegate: (request) => ctx.delegateTask(agent, task, request, delegationDepth + 1),
        ...(resumeCheckpoint ? { resumeCheckpoint } : {}),
        ...(saveCheckpoint ? { saveCheckpoint } : {}),
      })
      break
    } catch (error) {
      lastTransientError = error
      if (attempt < MAX_TRANSIENT_RETRIES && isTransientServiceError(error)) {
        logger.warn(
          { agentId: agent.id, taskId: task.taskId, attempt, error: error instanceof Error ? error.message : String(error) },
          'Transient service error during task execution; retrying after delay',
        )
        await sleep(TRANSIENT_RETRY_BASE_DELAY_MS * (attempt + 1))
        continue
      }
      throw error
    }
  }
  if (result === undefined) throw lastTransientError
  return result
}

export async function executeTask(
  ctx: AgentRuntimeContext,
  agentId: string,
  taskId: string,
  delegationDepth = 0,
  retryGuidance?: string,
  resumeCheckpoint?: AgentExecutionCheckpoint,
): Promise<AgentTask> {
  const prepared = await prepareExecution(ctx, agentId, taskId)
  if ('completed' in prepared) return prepared.completed
  const { agent, task, state } = prepared.ready

  try {
    const input = isPlainRecord(task.input)
      ? task.input as Record<string, unknown>
      : {}
    const taskContext = isPlainRecord(input.context)
      ? input.context as Record<string, unknown>
      : {}
    const executionPolicy = readExecutionPolicy(taskContext.executionPolicy)
    const missionId = state.missionId
    const saveCheckpoint = buildSaveCheckpoint(ctx, agentId, taskId, state)
    const result = await runWithTransientRetries(ctx, agent, task, {
      missionId,
      delegationDepth,
      taskContext,
      retryGuidance,
      executionPolicy,
      resumeCheckpoint,
      saveCheckpoint,
    })
    return await applyExecutionSuccess(ctx, agentId, task, state, taskId, result)
  } catch (error) {
    await applyExecutionFailure(ctx, task, state, taskId, error)
    throw error
  } finally {
    ctx.activeExecutions.delete(taskId)
  }
}
