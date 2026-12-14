import { readLearningBlock, toStringArray, entityIdFromPath } from './utils';
import type {
  HarnessLearningSource,
  HarnessLearningPolicy,
  HarnessGatePolicy,
  HarnessGateDecision,
  HarnessGateReason,
} from './types';
import { HARNESS_LEARNING_METADATA_KEY } from './types';

export function resolveHarnessLearningPolicy(source: HarnessLearningSource): HarnessLearningPolicy {
  const learning = readLearningBlock(source.metadata);
  const harnessLearning = readLearningBlock(source.harness?.metadata);

  const enabled = learning?.enabled === true || harnessLearning?.enabled === true;
  if (!enabled) {
    return {
      enabled: false,
      tenantAllowed: false,
      reason: 'harness learning is not enabled for this assistant',
    };
  }

  const tenantId = source.tenantId;
  if (!tenantId) {
    return {
      enabled: true,
      tenantAllowed: false,
      reason: 'the assistant has no tenant, so tenant opt-in cannot be confirmed',
    };
  }

  const allowedTenants = [
    ...toStringArray(learning?.allowedTenants),
    ...toStringArray(harnessLearning?.allowedTenants),
  ];
  if (allowedTenants.length > 0 && !allowedTenants.includes(tenantId)) {
    return {
      enabled: true,
      tenantAllowed: false,
      reason: `tenant "${tenantId}" is not in the allowed list for harness learning`,
    };
  }

  const envTenants = (process.env.HARNESS_LEARNING_TENANTS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (envTenants.length > 0 && !envTenants.includes(tenantId)) {
    return {
      enabled: true,
      tenantAllowed: false,
      reason: `tenant "${tenantId}" is not in HARNESS_LEARNING_TENANTS`,
    };
  }

  return { enabled: true, tenantAllowed: true, reason: 'harness learning is enabled for this assistant' };
}

export function decideHarnessGate(
  changedPaths: string[],
  affectedSkillIds: string[],
  policy: HarnessGatePolicy,
): HarnessGateDecision {
  const confirmBeforeSend: Record<string, boolean> = {};
  const scope = editScope(changedPaths);

  if (scope === 'advisory') {
    for (const id of affectedSkillIds) {
      confirmBeforeSend[id] = policy.skills.find((skill) => skill.id === id)?.confirmBeforeSend === true;
    }
    return {
      gated: false,
      requiresConfirmation: false,
      reason: 'advisory-only',
      scope,
      affectedSkillIds,
      confirmBeforeSend,
    };
  }

  const entityIds = changedPaths
    .map((path) => entityIdFromPath(path))
    .filter((id): id is string => id !== undefined);
  const scopedIds = [...new Set([...entityIds, ...affectedSkillIds])];
  const isSkillScope = scope === 'skill' && scopedIds.length > 0;

  const affected = isSkillScope
    ? policy.skills.filter((skill) => scopedIds.includes(skill.id))
    : policy.skills;

  if (isSkillScope && affected.length < scopedIds.length) {
    for (const id of scopedIds) {
      if (confirmBeforeSend[id] === undefined) {
        confirmBeforeSend[id] = policy.skills.find((skill) => skill.id === id)?.confirmBeforeSend === true;
      }
    }
    return {
      gated: true,
      requiresConfirmation: true,
      reason: 'unresolved-scope',
      scope: 'skill',
      affectedSkillIds: scopedIds,
      confirmBeforeSend,
    };
  }

  if (!isSkillScope && policy.skills.length === 0) {
    return {
      gated: true,
      requiresConfirmation: true,
      reason: 'unresolved-scope',
      scope: 'global',
      affectedSkillIds,
      confirmBeforeSend,
    };
  }

  let gated = false;
  let reason: HarnessGateReason = 'ungated';

  for (const skill of affected) {
    const flag = skill.confirmBeforeSend === true;
    confirmBeforeSend[skill.id] = flag;
    if (!flag) continue;
    gated = true;
    reason = 'confirmation-required';
  }

  return {
    gated,
    requiresConfirmation: gated,
    reason,
    scope: isSkillScope ? 'skill' : 'global',
    affectedSkillIds: isSkillScope ? scopedIds : affected.map((skill) => skill.id),
    confirmBeforeSend,
  };
}

export type HarnessEditScope = 'advisory' | 'skill' | 'global';

export function editScope(changedPaths: string[]): HarnessEditScope {
  if (changedPaths.length === 0) return 'advisory';
  if (changedPaths.every((path) => path.startsWith('heuristics') || path.startsWith('memory'))) {
    return 'advisory';
  }
  if (changedPaths.every((path) => path.startsWith('tools[') || path.startsWith('skills['))) {
    return 'skill';
  }
  return 'global';
}
