import { createHash } from 'node:crypto'
import { AgentDefinition, AgentState, AgentTask } from '../../types'
import { AgentDelegateRequest } from '../AgentExecutor'
import { startAgent } from './lifecycle'
import { isPlainRecord, readExecutionPolicy } from './policy'
import { registerAgentForMission } from './registry'
import { submitTask } from './tasks'
import { MAX_AGENTS_PER_MISSION, type AgentRuntimeContext } from './types'

function delegationIdFor(
  parent: AgentDefinition,
  parentTask: AgentTask,
  request: AgentDelegateRequest,
  missionId: string,
  role: string,
  systemPrompt: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify({
      missionId,
      parentAgentId: parent.id,
      parentTaskId: parentTask.taskId,
      goal: request.goal,
      role,
      systemPrompt,
    }))
    .digest('hex')
    .slice(0, 24)
}

function buildChildDefinition(
  parent: AgentDefinition,
  parentTask: AgentTask,
  request: AgentDelegateRequest,
  parentState: AgentState,
  agentId: string,
  role: string,
  systemPrompt: string,
): AgentDefinition {
  const now = new Date().toISOString()
  return {
    ...parent,
    id: agentId,
    name: `${role} agent`,
    description: `Mission-scoped delegate for ${parentTask.taskId}: ${request.goal}`,
    type: role,
    systemPrompt,
    metadata: { ...parent.metadata, missionId: parentState.missionId, parentAgentId: parent.id },
    createdAt: now,
    updatedAt: now,
  }
}

export async function delegateTask(
  ctx: AgentRuntimeContext,
  parent: AgentDefinition,
  parentTask: AgentTask,
  request: AgentDelegateRequest,
  delegationDepth: number,
): Promise<unknown> {
  if (delegationDepth > ctx.executor.maxDelegationDepth) {
    throw new Error(`Maximum delegation depth of ${ctx.executor.maxDelegationDepth} exceeded`)
  }
  const parentState = ctx.states.get(parent.id)
  if (!parentState) throw new Error(`Parent agent ${parent.id} has no active mission state`)
  const missionAgents = ctx.missionAgents.get(parentState.missionId)
  const role = request.role?.trim() || 'delegate'
  const systemPrompt = request.systemPrompt || `You are a ${role} agent. Complete the delegated goal and report your findings.`
  const delegationId = delegationIdFor(parent, parentTask, request, parentState.missionId, role, systemPrompt)
  const agentId = `agent-delegation-${delegationId}`
  if ((missionAgents?.size || 0) >= MAX_AGENTS_PER_MISSION && !missionAgents?.has(agentId)) {
    throw new Error(`Mission agent limit of ${MAX_AGENTS_PER_MISSION} reached`)
  }
  const child = buildChildDefinition(parent, parentTask, request, parentState, agentId, role, systemPrompt)
  registerAgentForMission(ctx, parentState.missionId, child)
  if (ctx.startDelegatedAgent) {
    await ctx.startDelegatedAgent(agentId, parentState.missionId)
  } else {
    startAgent(ctx, agentId, parentState.missionId)
  }

  const parentInput = isPlainRecord(parentTask.input)
    ? parentTask.input as Record<string, unknown>
    : {}
  const parentContext = isPlainRecord(parentInput.context)
    ? parentInput.context as Record<string, unknown>
    : {}
  const executionPolicy = readExecutionPolicy(parentContext.executionPolicy)
  const childTask = submitTask(ctx, agentId, {
    taskId: `${parentTask.taskId}:delegation:${delegationId}`,
    type: 'delegated',
    input: {
      prompt: request.goal,
      context: {
        missionId: parentState.missionId,
        parentAgentId: parent.id,
        parentTaskId: parentTask.taskId,
        ...(executionPolicy ? { executionPolicy } : {}),
      },
    },
    priority: parentTask.priority,
    status: 'pending',
  })
  const completed = ctx.executeDelegatedTask
    ? await ctx.executeDelegatedTask(agentId, childTask.taskId, delegationDepth)
    : await ctx.executeTask(agentId, childTask.taskId, delegationDepth)
  return completed.result
}
