import { v4 as uuidv4 } from 'uuid'
import { logger } from '@stage7/shared'
import { AgentTask } from '../../types'
import type { AgentRuntimeContext, TaskUpdateListener } from './types'

export function submitTask(
  ctx: AgentRuntimeContext,
  agentId: string,
  task: Omit<AgentTask, 'agentId' | 'taskId' | 'createdAt'> & { taskId?: string },
): AgentTask {
  if (!ctx.agents.has(agentId)) {
    throw new Error(`Agent ${agentId} not found`)
  }
  const fullTask: AgentTask = {
    ...task,
    agentId,
    taskId: task.taskId || uuidv4(),
    createdAt: new Date().toISOString(),
  }
  const existing = ctx.tasks.get(fullTask.taskId)
  if (existing) {
    if (existing.agentId !== agentId) {
      throw new Error(`Task ${fullTask.taskId} is already assigned to another agent`)
    }
    return existing
  }
  ctx.tasks.set(fullTask.taskId, fullTask)
  logger.info({ agentId, taskId: fullTask.taskId }, 'Task submitted')
  return fullTask
}

export function getTask(ctx: AgentRuntimeContext, taskId: string): AgentTask | undefined {
  return ctx.tasks.get(taskId)
}

export function subscribeToTaskUpdates(
  ctx: AgentRuntimeContext,
  taskId: string,
  listener: TaskUpdateListener,
): () => void {
  const listeners = ctx.taskUpdateListeners.get(taskId) || new Set<TaskUpdateListener>()
  listeners.add(listener)
  ctx.taskUpdateListeners.set(taskId, listeners)

  const task = ctx.tasks.get(taskId)
  if (task) listener(task)

  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) ctx.taskUpdateListeners.delete(taskId)
  }
}

export function publishTaskUpdate(ctx: AgentRuntimeContext, task: AgentTask): void {
  for (const listener of ctx.taskUpdateListeners.get(task.taskId) || []) {
    try {
      listener(task)
    } catch (error) {
      logger.warn(
        { taskId: task.taskId, error: error instanceof Error ? error.message : String(error) },
        'Agent task update listener failed',
      )
    }
  }
}

export function restoreTask(ctx: AgentRuntimeContext, task: AgentTask): void {
  if (!ctx.agents.has(task.agentId)) {
    throw new Error(`Agent ${task.agentId} must be registered before restoring task ${task.taskId}`)
  }
  if (task.status === 'completed') delete task.error
  ctx.tasks.set(task.taskId, task)
}

export function completeTask(ctx: AgentRuntimeContext, taskId: string, result?: any): AgentTask | undefined {
  const task = ctx.tasks.get(taskId)
  if (!task) return undefined
  task.status = 'completed'
  task.completedAt = new Date().toISOString()
  task.result = result
  delete task.error
  ctx.tasks.set(taskId, task)
  logger.info({ taskId }, 'Task completed')
  publishTaskUpdate(ctx, task)
  return task
}

export function failTask(ctx: AgentRuntimeContext, taskId: string, error: string): AgentTask | undefined {
  const task = ctx.tasks.get(taskId)
  if (!task) return undefined
  task.status = 'failed'
  task.error = error
  const state = ctx.states.get(task.agentId)
  if (state) {
    state.status = 'waiting'
    state.context = {
      ...state.context,
      activeTaskId: undefined,
      currentTaskId: undefined,
      lastFailedTaskId: taskId,
      lastError: error,
    }
    ctx.states.set(task.agentId, state)
  }
  ctx.tasks.set(taskId, task)
  logger.error({ taskId, error }, 'Task failed')
  publishTaskUpdate(ctx, task)
  return task
}
