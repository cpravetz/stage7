import { v4 as uuidv4 } from 'uuid'
import { logger } from '@stage7/shared'
import { AgentCollaboration, AgentSpecialization } from '../../types'
import type { AgentRuntimeContext } from './types'

export function createCollaboration(
  ctx: AgentRuntimeContext,
  participants: string[],
): AgentCollaboration {
  const collaboration: AgentCollaboration = {
    collaborationId: uuidv4(),
    participants,
    status: 'active',
    messages: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  ctx.collaborations.set(collaboration.collaborationId, collaboration)
  logger.info({ collaborationId: collaboration.collaborationId, participants }, 'Collaboration created')
  return collaboration
}

export function sendMessage(
  ctx: AgentRuntimeContext,
  collaborationId: string,
  from: string,
  content: string,
): AgentCollaboration | undefined {
  const collaboration = ctx.collaborations.get(collaborationId)
  if (!collaboration) return undefined

  collaboration.messages.push({
    from,
    to: '',
    content,
    timestamp: new Date().toISOString(),
  })
  collaboration.updatedAt = new Date().toISOString()
  ctx.collaborations.set(collaborationId, collaboration)
  logger.info({ collaborationId, from }, 'Message sent')
  return collaboration
}

export function registerSpecialization(
  ctx: AgentRuntimeContext,
  agentId: string,
  specialization: AgentSpecialization,
): void {
  const existing = ctx.specializations.get(agentId) || []
  existing.push(specialization)
  ctx.specializations.set(agentId, existing)
  logger.info({ agentId, domain: specialization.domain }, 'Specialization registered')
}

export function getSpecializations(
  ctx: AgentRuntimeContext,
  agentId: string,
): AgentSpecialization[] {
  return ctx.specializations.get(agentId) || []
}
