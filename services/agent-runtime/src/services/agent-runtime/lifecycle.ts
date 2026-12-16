import { logger } from '@stage7/shared'
import { AgentState } from '../../types'
import type { AgentRuntimeContext } from './types'

function resumeExistingAgentState(existing: AgentState): void {
  if (existing.status === 'running' && !existing.context.currentTaskId) {
    existing.status = 'waiting'
    delete existing.context.activeTaskId
  } else if (existing.status !== 'failed' && existing.status !== 'running') {
    existing.status = 'waiting'
  }
  existing.startedAt ||= new Date().toISOString()
}

export function startAgent(ctx: AgentRuntimeContext, agentId: string, missionId: string): AgentState {
  const agent = ctx.agents.get(agentId)
  if (!agent) {
    throw new Error(`Agent ${agentId} not found`)
  }

  const existing = ctx.states.get(agentId)
  if (existing) {
    if (existing.missionId !== missionId) {
      throw new Error(`Agent ${agentId} is already assigned to mission ${existing.missionId}`)
    }
    resumeExistingAgentState(existing)
    ctx.states.set(agentId, existing)
    logger.info({ agentId, missionId, status: existing.status }, 'Existing agent resumed without discarding its checkpoint')
    return existing
  }

  const state: AgentState = {
    agentId,
    tenantId: agent.tenantId,
    missionId,
    status: 'waiting',
    context: {},
    artifacts: [],
    assignedAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
  }

  ctx.states.set(agentId, state)
  logger.info({ agentId, missionId }, 'Agent started')
  return state
}

export function restoreAgentState(ctx: AgentRuntimeContext, state: AgentState): void {
  if (!ctx.agents.has(state.agentId)) {
    throw new Error(`Agent ${state.agentId} must be registered before restoring its state`)
  }
  const restored = { ...state, context: { ...state.context } }
  if (restored.status === 'running') {
    restored.status = 'waiting'
    delete restored.context.currentTaskId
    delete restored.context.activeTaskId
  }
  ctx.states.set(state.agentId, restored)
}

export function stopAgent(ctx: AgentRuntimeContext, agentId: string): void {
  const state = ctx.states.get(agentId)
  if (state) {
    state.status = 'idle'
    state.completedAt = new Date().toISOString()
    ctx.states.set(agentId, state)
    logger.info({ agentId }, 'Agent stopped')
  }
}

export function stopAllAgentsForMission(ctx: AgentRuntimeContext, missionId: string): void {
  const map = ctx.missionAgents.get(missionId)
  if (!map) return
  for (const agentId of map.keys()) {
    const state = ctx.states.get(agentId)
    if (state) {
      state.status = 'idle'
      state.completedAt = state.completedAt || new Date().toISOString()
      ctx.states.set(agentId, state)
      logger.info({ agentId, missionId }, 'Agent stopped on mission completion')
    }
  }
}

export function getAgentState(ctx: AgentRuntimeContext, agentId: string): AgentState | undefined {
  return ctx.states.get(agentId)
}
