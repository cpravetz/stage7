import { logger } from '@stage7/shared'
import { AgentState, AgentTask } from '../../types'
import {
  AgentExecutionCheckpoint,
  AgentExecutionResult,
  parseAgentExecutionCheckpoint,
} from '../AgentExecutor'
import { asRecord, withoutTaskCheckpoint } from './policy'
import { publishTaskUpdate } from './tasks'
import type { AgentRuntimeContext } from './types'

export type SaveCheckpointFn = (checkpoint: AgentExecutionCheckpoint) => Promise<void>

export function buildSaveCheckpoint(
  ctx: AgentRuntimeContext,
  agentId: string,
  taskId: string,
  state: AgentState,
): SaveCheckpointFn | undefined {
  if (ctx.saveExecutionCheckpoint) {
    return async (checkpoint: AgentExecutionCheckpoint) => {
      await ctx.saveExecutionCheckpoint!(agentId, taskId, checkpoint)
    }
  }
  if (ctx.persistAgentState) {
    return async (checkpoint: AgentExecutionCheckpoint) => {
      const currentCheckpoints = asRecord(state.context.executionCheckpoints)
      state.context = {
        ...state.context,
        executionCheckpoints: { ...currentCheckpoints, [taskId]: checkpoint },
      }
      await ctx.persistAgentState?.(state)
    }
  }
  return undefined
}

export async function applyExecutionSuccess(
  ctx: AgentRuntimeContext,
  agentId: string,
  task: AgentTask,
  state: AgentState,
  taskId: string,
  result: AgentExecutionResult,
): Promise<AgentTask> {
  task.status = 'completed'
  task.completedAt = new Date().toISOString()
  task.result = result
  delete task.error
  ctx.tasks.set(taskId, task)
  const receipts = state.context.taskReceipts && typeof state.context.taskReceipts === 'object'
    ? state.context.taskReceipts as Record<string, unknown>
    : {}
  state.context = {
    ...state.context,
    taskReceipts: {
      ...receipts,
      [taskId]: { status: 'completed', result, completedAt: task.completedAt },
    },
    activeTaskId: undefined,
    currentTaskId: undefined,
    executionCheckpoints: withoutTaskCheckpoint(state.context.executionCheckpoints, taskId),
    lastCompletedTaskId: taskId,
    lastTaskResult: result,
  }
  delete state.context.lastError
  state.status = 'waiting'
  ctx.states.set(agentId, state)
  await ctx.persistAgentState?.(state)
  logger.info({ agentId, taskId, toolCalls: result.toolCalls }, 'Agent task completed')
  publishTaskUpdate(ctx, task)
  return task
}

export async function applyExecutionFailure(
  ctx: AgentRuntimeContext,
  task: AgentTask,
  state: AgentState,
  taskId: string,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error)
  task.status = 'failed'
  task.error = message
  task.completedAt = new Date().toISOString()
  ctx.tasks.set(taskId, task)
  const checkpoints = asRecord(state.context.executionCheckpoints)
  const checkpoint = parseAgentExecutionCheckpoint(checkpoints[taskId])
  const hasUncertainAction = !!checkpoint?.pendingAction
  const hasExecutionCheckpoint = checkpoint !== undefined
  state.status = hasUncertainAction ? 'failed' : 'waiting'
  const receipts = state.context.taskReceipts && typeof state.context.taskReceipts === 'object'
    ? state.context.taskReceipts as Record<string, unknown>
    : {}
  state.context = {
    ...state.context,
    taskReceipts: {
      ...receipts,
      [taskId]: { status: 'failed', error: message, completedAt: task.completedAt },
    },
    activeTaskId: hasUncertainAction || hasExecutionCheckpoint ? taskId : undefined,
    currentTaskId: undefined,
    lastFailedTaskId: taskId,
    lastError: message,
  }
  ctx.states.set(state.agentId, state)
  await ctx.persistAgentState?.(state)
  logger.error({ agentId: state.agentId, taskId, error: message }, 'Agent task failed')
  publishTaskUpdate(ctx, task)
}
