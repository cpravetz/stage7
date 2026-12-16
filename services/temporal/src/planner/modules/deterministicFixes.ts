import { Plan, Task } from '@stage7/shared';
import { logger } from '@stage7/shared';
import { PlanSchema } from '@stage7/shared';
import { canonicalMissionAgentRole } from '../../agent/AgentRuntimeConfig';
import { classifyFieldIssues } from './coercion';
import { repairDeclaredDependencyInstructions } from './dependencyRepair';
import { normalizeCapabilitySetupTasks } from './capabilityNormalization';
import { setValueAtPath } from './pathUtils';

export function sanitizePlan(obj: any): any {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sanitizePlan);
  const out: any = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'outout' && 'outcome' in obj === false) {
      out['outcome'] = v;
      continue;
    }
    out[k] = sanitizePlan(v);
  }
  return out;
}
export function applyPlannerDefaults(plan: any): any {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.phases)) return plan;
  for (const phase of plan.phases) {
    if (!phase || typeof phase !== 'object' || Array.isArray(phase)) continue;
    if (phase.requiresApproval === undefined) phase.requiresApproval = false;
    if (!Array.isArray(phase.tasks)) continue;
    for (const task of phase.tasks) {
      if (task && typeof task === 'object' && !Array.isArray(task)) {
        if (task.status === undefined) task.status = 'pending';
        task.requiredActions = [];
        // Normalize routing fields BEFORE validation so planner enum typos never
        // reach the Brain remediation loop. selectionCriteria must be set
        // explicitly: omitting the field would route as the router's implicit
        // 'balanced' default instead of the cost default.
        const COMPLEXITY_VALUES = ['low', 'medium', 'high'];
        const CRITERIA_VALUES = ['cost', 'speed', 'accuracy', 'creativity'];
        if (!COMPLEXITY_VALUES.includes(task.estimatedComplexity)) task.estimatedComplexity = 'medium';
        if (!CRITERIA_VALUES.includes(task.selectionCriteria)) task.selectionCriteria = 'cost';
        if (typeof task.agentRole === 'string' && task.agentRole.trim()) {
          task.agentRole = canonicalMissionAgentRole(task.agentRole);
        }
      }
    }
  }
  return plan;
}

export function allTasks(plan: any): Task[] {
  const phases: any[] = Array.isArray(plan?.phases) ? plan.phases : [];
  return phases.flatMap((phase: any) => (Array.isArray(phase?.tasks) ? phase.tasks : []));
}

export function mintUniqueId(phaseId: string, usedIds: Set<string>): string {
  let counter = 1;
  let candidate = `${phaseId}-task-${counter}`;
  while (usedIds.has(candidate)) {
    counter += 1;
    candidate = `${phaseId}-task-${counter}`;
  }
  return candidate;
}

/**
 * Renames duplicate task ids to unique ids and rewrites dependsOnTaskIds references to match.
 * The first occurrence of an id is kept; later duplicates get a fresh `<phaseId>-task-<n>` id
 * (never the reserved amendment prefix). References are rewritten only within the duplicate's own
 * phase, and only when the kept occurrence lives in a different phase (so a consumer in the
 * duplicate's phase cannot have meant the kept task); otherwise the reference is genuinely
 * ambiguous and is left for validation to surface.
 */
export function renameDuplicateTaskIds(plan: Plan): number {
  const phases: any[] = Array.isArray((plan as any).phases) ? (plan as any).phases : [];
  const firstOccurrence = new Map<string, { phaseIndex: number; taskIndex: number }>();
  const usedIds = new Set<string>();
  for (const [phaseIndex, phase] of phases.entries()) {
    for (const [taskIndex, task] of (phase.tasks || []).entries()) {
      const id = String(task.id);
      if (!firstOccurrence.has(id)) {
        firstOccurrence.set(id, { phaseIndex, taskIndex });
        usedIds.add(id);
      }
    }
  }
  let renamed = 0;
  for (const [phaseIndex, phase] of phases.entries()) {
    for (const [taskIndex, task] of (phase.tasks || []).entries()) {
      const id = String(task.id);
      const first = firstOccurrence.get(id)!;
      if (first.phaseIndex === phaseIndex && first.taskIndex === taskIndex) continue;
      const oldId = task.id;
      const newId = mintUniqueId(String(phase.id), usedIds);
      task.id = newId;
      usedIds.add(newId);
      // Rewrite same-phase references when the kept occurrence is in another phase.
      if (first.phaseIndex !== phaseIndex) {
        for (const sibling of phase.tasks || []) {
          if (sibling.id === newId) continue;
          if (Array.isArray(sibling.dependsOnTaskIds) && sibling.dependsOnTaskIds.includes(oldId)) {
            sibling.dependsOnTaskIds = sibling.dependsOnTaskIds.map((dep: string) => (dep === oldId ? newId : dep));
          }
        }
      }
      logger.info({ missionId: undefined, oldId, newId, phaseId: phase.id }, 'Renamed duplicate planner task id');
      renamed += 1;
    }
  }
  return renamed;
}

/** Drops self-dependencies, dependencies on unknown task ids, and dependencies on later phases. */
export function dropInvalidDependencies(plan: Plan): void {
  const phases: any[] = Array.isArray((plan as any).phases) ? (plan as any).phases : [];
  const allIds = new Set<string>();
  const taskPhaseIndex = new Map<string, number>();
  phases.forEach((phase: any, phaseIndex: number) => {
    for (const task of phase.tasks || []) {
      const id = String(task.id);
      allIds.add(id);
      taskPhaseIndex.set(id, phaseIndex);
    }
  });
  phases.forEach((phase: any, phaseIndex: number) => {
    for (const task of phase.tasks || []) {
      const dependencies: string[] = Array.isArray(task.dependsOnTaskIds) ? task.dependsOnTaskIds : [];
      task.dependsOnTaskIds = dependencies.filter((dependencyId) => {
        if (dependencyId === task.id) return false;
        if (!allIds.has(dependencyId)) return false;
        const dependencyPhaseIndex = taskPhaseIndex.get(dependencyId);
        if (dependencyPhaseIndex !== undefined && dependencyPhaseIndex > phaseIndex) return false;
        return true;
      });
    }
  });
}

export const DELIVERY_ARTIFACT_PATTERN = /\b(?:sms|text|email|message|delivery)[-_ ]?(?:message[-_ ]?)?(?:id|status)\b/i;

/** The finish rules: force a plan into the shape the runtime expects before it ships. */
export function applyFinishRules(plan: Plan, missionPrompt: string): void {
  plan.requiresClarification = false;
  plan.clarificationQuestions = [];
  // A plan with no phases array at all is missing required structure: leave it for validation
  // (and remediation) rather than inventing a default phase here. Only an empty array triggers
  // the single safe default phase below, once every other phase field is already valid.
  if (!Array.isArray(plan.phases)) return;
  if (plan.phases.length === 0) {
    plan.summary = (typeof plan.summary === 'string' ? plan.summary.trim() : '') || missionPrompt;
    plan.phases = [{
      id: 'phase-1',
      name: 'Complete requested outcome',
      goal: missionPrompt,
      requiresApproval: false,
      status: 'pending',
      tasks: [{
        id: 'phase-1-task-1',
        title: 'Complete the requested outcome',
        description: missionPrompt,
        agentRole: 'mission-executor',
        systemPrompt: `Achieve the requested outcome: ${missionPrompt}. Do not invent missing information. Try authorized alternatives first; if a specific required value is unavailable and no safe alternative can complete the outcome, ask one focused question for that value.`,
        dependsOnTaskIds: [],
        expectedArtifacts: [],
        requiredActions: [],
        status: 'pending',
        artifacts: [],
      }],
    }];
  }
  const filterDeliveryArtifacts = !DELIVERY_ARTIFACT_PATTERN.test(missionPrompt);
  for (const phase of plan.phases) {
    phase.requiresApproval = false;
    phase.approvalQuestion = undefined;
    for (const task of phase.tasks) {
      if (filterDeliveryArtifacts) {
        task.expectedArtifacts = (task.expectedArtifacts || []).filter((artifact) =>
          !DELIVERY_ARTIFACT_PATTERN.test(String(artifact).replace(/[_-]+/g, ' ')),
        );
      }
      task.requiredActions = [];
    }
  }
}

/**
 * Everything that never needs the Brain, run to a fixpoint BEFORE validation so validation sees
 * exactly what will ship: sanitization + defaults, mechanical type coercions, duplicate-id
 * renaming with reference rewriting, dropping invalid dependencies, repairing declared dependency
 * instructions, conservative capability-setup normalization, and the finish rules.
 */
export function applyDeterministicFixes(input: unknown, missionPrompt: string): Plan {
  const sanitized = sanitizePlan(input);
  if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) {
    return sanitized as Plan;
  }
  const plan = sanitized as any;
  // Do NOT default a missing phases array to []: a plan with no phases is structurally incomplete
  // and must be rejected and remediated (e.g. the Brain omitted the whole plan), not silently
  // "fixed" into an empty plan. Empty arrays are still handled by the finish rules below.
  applyPlannerDefaults(plan);

  // Coercion fixpoint: apply mechanical type coercions until the schema is satisfied or no
  // further coercion applies. The no-change guard guarantees termination of this pure pass.
  for (let guard = 0; guard < 1000; guard += 1) {
    const parsed = PlanSchema.safeParse(plan);
    if (parsed.success) break;
    const { coercions } = classifyFieldIssues(parsed.error.issues as any, plan);
    if (coercions.length === 0) break;
    const before = JSON.stringify(plan);
    for (const coercion of coercions) {
      try {
        setValueAtPath(plan, coercion.path, coercion.replacement);
      } catch {
        // A coercion whose path no longer resolves is skipped; the next parse re-checks.
      }
    }
    if (JSON.stringify(plan) === before) break;
  }

  // repairDeclaredDependencyInstructions expects string prompts; guarantee that invariant.
  for (const task of allTasks(plan)) {
    if (typeof task.systemPrompt !== 'string') (task as any).systemPrompt = '';
  }

  renameDuplicateTaskIds(plan as Plan);
  dropInvalidDependencies(plan as Plan);
  const dependencyRepairs = repairDeclaredDependencyInstructions(plan as Plan);
  if (dependencyRepairs > 0) {
    logger.info({ dependencyRepairs }, 'Repaired declared task dependencies locally');
  }
  normalizeCapabilitySetupTasks(plan as Plan, missionPrompt);
  applyFinishRules(plan as Plan, missionPrompt);
  return plan as Plan;
}
