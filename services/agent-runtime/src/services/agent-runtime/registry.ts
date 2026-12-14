import { v4 as uuidv4 } from 'uuid'
import { logger, Stage7Error } from '@stage7/shared'
import { AgentDefinition } from '../../types'
import type { AgentRuntimeContext } from './types'

export function registerAgent(ctx: AgentRuntimeContext, definition: AgentDefinition): void {
  ctx.agents.set(definition.id, definition)
  logger.info({ agentId: definition.id }, 'Agent registered')
}

function validatedMissionMetadata(missionId: string, definition: AgentDefinition): Record<string, unknown> {
  if (typeof definition.tenantId !== 'string' || !definition.tenantId.trim()) {
    throw Stage7Error.badRequest('Mission Agent definition requires a tenant ID')
  }
  if (
    !Array.isArray(definition.tools)
    || !definition.tools.every((tool) => typeof tool === 'string' && tool.trim().length > 0)
  ) {
    throw Stage7Error.badRequest('Mission Agent definition tools must be an array of non-empty tool IDs')
  }
  if (
    definition.metadata !== undefined
    && (!definition.metadata || typeof definition.metadata !== 'object' || Array.isArray(definition.metadata))
  ) {
    throw Stage7Error.badRequest('Mission Agent definition metadata must be an object')
  }
  if (
    definition.toolPolicy !== undefined
    && (!definition.toolPolicy || !['all', 'allowlist'].includes(definition.toolPolicy.mode))
  ) {
    throw Stage7Error.badRequest('Mission Agent definition has an invalid tool policy')
  }
  const metadata = definition.metadata && typeof definition.metadata === 'object' && !Array.isArray(definition.metadata)
    ? definition.metadata
    : {}
  if (metadata.missionId !== undefined && metadata.missionId !== missionId) {
    throw Stage7Error.badRequest('Mission Agent metadata missionId must match its registration scope')
  }
  return metadata
}

function assertReusableMissionAgent(
  existingMissionAgent: AgentDefinition,
  defWithId: AgentDefinition,
  id: string,
): void {
  const currentMode = existingMissionAgent.toolPolicy?.mode || 'all'
  const requestedMode = defWithId.toolPolicy?.mode || 'all'
  const currentTools = [...existingMissionAgent.tools].sort()
  const requestedTools = [...defWithId.tools].sort()
  if (
    existingMissionAgent.tenantId !== defWithId.tenantId
    || currentMode !== requestedMode
    || currentTools.length !== requestedTools.length
    || currentTools.some((tool, index) => tool !== requestedTools[index])
  ) {
    throw new Stage7Error(`Mission Agent ${id} cannot be re-registered with a different tenant or tool policy`, 409)
  }
}

export function registerAgentForMission(
  ctx: AgentRuntimeContext,
  missionId: string,
  definition: AgentDefinition,
): AgentDefinition {
  if (!missionId.trim()) throw Stage7Error.badRequest('Mission ID is required to register a mission Agent')
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    throw Stage7Error.badRequest('Mission Agent definition must be an object')
  }
  const metadata = validatedMissionMetadata(missionId, definition)

  const map = ctx.missionAgents.get(missionId) || new Map<string, AgentDefinition>()
  const id = definition.id || `${missionId}:agent-${uuidv4()}`
  if (!id.trim()) throw Stage7Error.badRequest('Mission Agent ID cannot be empty')
  const defWithId: AgentDefinition = {
    ...definition,
    id,
    metadata: { ...metadata, missionId },
  }
  const existing = ctx.agents.get(id)
  const existingMissionAgent = map.get(id)
  if (existing && !existingMissionAgent) {
    throw new Stage7Error(`Agent ID ${id} is already registered outside mission ${missionId}`, 409)
  }
  if (existingMissionAgent) {
    assertReusableMissionAgent(existingMissionAgent, defWithId, id)
    return existingMissionAgent
  }
  map.set(id, defWithId)
  ctx.missionAgents.set(missionId, map)
  ctx.agents.set(id, defWithId)
  logger.info({ agentId: id, missionId }, 'Agent registered for mission')
  return defWithId
}

export function unregisterAgent(ctx: AgentRuntimeContext, agentId: string): boolean {
  const existed = ctx.agents.delete(agentId)
  ctx.states.delete(agentId)
  ctx.specializations.delete(agentId)
  for (const [missionId, map] of ctx.missionAgents.entries()) {
    if (map.delete(agentId)) {
      if (map.size === 0) ctx.missionAgents.delete(missionId)
      break
    }
  }
  if (existed) {
    logger.info({ agentId }, 'Agent unregistered')
  }
  return existed
}

export function getAgent(ctx: AgentRuntimeContext, agentId: string): AgentDefinition | undefined {
  return ctx.agents.get(agentId)
}

export function listAgents(ctx: AgentRuntimeContext, tenantId?: string): AgentDefinition[] {
  const all = Array.from(ctx.agents.values())
  if (!tenantId) return all
  return all.filter((a) => a.tenantId === tenantId)
}

export function listAgentsForMission(ctx: AgentRuntimeContext, missionId: string): AgentDefinition[] {
  const map = ctx.missionAgents.get(missionId)
  if (!map) return []
  return Array.from(map.values())
}
