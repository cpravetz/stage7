import { AgentDefinition, AgentToolPolicy } from '@stage7/shared';
import { missionAgentRoleKey } from '../AgentRuntimeConfig';
import type { MissionAgentToolGrant } from './agentTypes';

export function parseMissionAgentToolPolicies(value: unknown): Map<string, MissionAgentToolGrant> {
  if (value === undefined) return new Map();
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('metadata.agentToolPolicies must be an object keyed by Agent role or "*"');
  }

  const policies = new Map<string, MissionAgentToolGrant>();
  for (const [rawRole, rawPolicy] of Object.entries(value)) {
    const role = rawRole.trim().toLowerCase();
    if (role !== '*' && !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(role)) {
      throw new Error(`metadata.agentToolPolicies contains invalid Agent role '${rawRole}'`);
    }
    if (policies.has(role)) {
      throw new Error(`metadata.agentToolPolicies contains duplicate normalized Agent role '${role}'`);
    }
    if (!rawPolicy || typeof rawPolicy !== 'object' || Array.isArray(rawPolicy)) {
      throw new Error(`metadata.agentToolPolicies.${rawRole} must be an object`);
    }

    const policy = rawPolicy as Record<string, unknown>;
    const unknownFields = Object.keys(policy).filter((key) => key !== 'mode' && key !== 'tools');
    if (unknownFields.length > 0) {
      throw new Error(`metadata.agentToolPolicies.${rawRole} contains unsupported field '${unknownFields[0]}'`);
    }
    if (policy.mode === 'all') {
      if (policy.tools !== undefined && (!Array.isArray(policy.tools) || policy.tools.length > 0)) {
        throw new Error(`metadata.agentToolPolicies.${rawRole}.tools must be omitted or empty when mode is 'all'`);
      }
      policies.set(role, { mode: 'all' });
      continue;
    }
    if (policy.mode !== 'allowlist' || !Array.isArray(policy.tools) || policy.tools.length > 100) {
      throw new Error(`metadata.agentToolPolicies.${rawRole} must define mode 'all' or an allowlist of at most 100 tool IDs`);
    }
    const tools = policy.tools.map((tool) => typeof tool === 'string' ? tool.trim() : '');
    if (tools.some((tool) => !tool) || new Set(tools).size !== tools.length) {
      throw new Error(`metadata.agentToolPolicies.${rawRole}.tools must contain unique, non-empty tool IDs`);
    }
    policies.set(role, { mode: 'allowlist', tools });
  }
  return policies;
}

export function resolveToolAccess(
  agentRole: string,
  agentToolPolicies: Map<string, MissionAgentToolGrant>,
): { tools: string[]; policy?: AgentToolPolicy } {
  const key = agentRole.trim().toLowerCase();
  const canonicalKey = missionAgentRoleKey(agentRole);
  const grant = agentToolPolicies.get(key)
    || agentToolPolicies.get(canonicalKey)
    || agentToolPolicies.get('*');
  if (!grant) return { tools: [] };
  return {
    tools: grant.mode === 'allowlist' ? [...(grant.tools || [])] : [],
    policy: { mode: grant.mode },
  };
}

export function assertToolAccess(
  agent: AgentDefinition,
  role: string,
  agentToolPolicies: Map<string, MissionAgentToolGrant>,
): void {
  const expected = resolveToolAccess(role, agentToolPolicies);
  const existingMode = agent.toolPolicy?.mode || 'all';
  const expectedMode = expected.policy?.mode || 'all';
  const existingTools = [...agent.tools].sort();
  const expectedTools = [...expected.tools].sort();
  if (
    existingMode !== expectedMode
    || existingTools.length !== expectedTools.length
    || existingTools.some((tool, index) => tool !== expectedTools[index])
  ) {
    throw new Error(
      `Persisted mission Agent ${agent.id} has a tool policy that differs from metadata.agentToolPolicies`,
    );
  }
}
