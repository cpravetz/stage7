import { PlannerLocus, PlannerIssue } from './plannerTypes';
import { PlanSchema } from '@stage7/shared';

const RESERVED_AMENDMENT_PREFIX = '-amendment-';

function getValueAtPath(value: unknown, path: PropertyKey[]): unknown {
  return path.reduce<unknown>((current, key) => {
    if (current === null || typeof current !== 'object') return undefined;
    return (current as Record<PropertyKey, unknown>)[key];
  }, value);
}

function valueType(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function invalidTypeExpected(issue: { code?: string; expected?: unknown }): string | undefined {
  return issue.code === 'invalid_type' && typeof issue.expected === 'string' ? issue.expected : undefined;
}

const COERCION_FAILED = Symbol('coercion-failed');

function coerceValue(expectedType: string, currentValue: unknown): unknown | typeof COERCION_FAILED {
  const expected = expectedType.toLowerCase();
  if (expected === 'string' && currentValue && typeof currentValue === 'object' && !Array.isArray(currentValue)) {
    const obj = currentValue as Record<string, unknown>;
    for (const key of ['name', 'title', 'id', 'value', 'text', 'content', 'summary']) {
      if (typeof obj[key] === 'string' && (obj[key] as string).trim().length > 0) return obj[key];
    }
    return COERCION_FAILED;
  }
  if (expected.startsWith('array') && currentValue && typeof currentValue === 'object' && !Array.isArray(currentValue)) {
    return [currentValue];
  }
  if (expected === 'string' && (typeof currentValue === 'number' || typeof currentValue === 'boolean')) {
    return String(currentValue);
  }
  if (expected === 'string' && (currentValue === null || currentValue === undefined)) {
    return '';
  }
  return COERCION_FAILED;
}

function classifyFieldIssues(
  issues: Array<{ code?: string; expected?: unknown; path: PropertyKey[] }>,
  plan: unknown,
): { coercions: Array<{ path: PropertyKey[]; replacement: unknown }>; fieldRepair?: { path: PropertyKey[]; expectedType: string; receivedType: string; currentValue: unknown } } {
  const coercions: Array<{ path: PropertyKey[]; replacement: unknown }> = [];
  let fieldRepair: { path: PropertyKey[]; expectedType: string; receivedType: string; currentValue: unknown } | undefined;
  for (const issue of issues) {
    const expectedType = invalidTypeExpected(issue);
    if (!expectedType || issue.path.length < 2) continue;
    const currentValue = getValueAtPath(plan, issue.path);
    const receivedType = valueType(currentValue);
    const isArtifactElement =
      issue.path.length >= 3 &&
      issue.path[issue.path.length - 2] === 'expectedArtifacts' &&
      typeof issue.path[issue.path.length - 1] === 'number';
    const hasNumericSegment = issue.path.some((part) => typeof part === 'number');

    const replacement = coerceValue(expectedType, currentValue);
    if (replacement !== COERCION_FAILED) {
      if (!hasNumericSegment || isArtifactElement) {
        coercions.push({ path: issue.path, replacement });
        continue;
      }
    }
    fieldRepair ??= { path: issue.path, expectedType, receivedType, currentValue };
  }
  return { coercions, fieldRepair };
}

function plannerFieldRepairPrompt(repair: { path: PropertyKey[]; expectedType: string; receivedType: string; currentValue: unknown }): string {
  const path = repair.path.map((part, index) =>
    typeof part === 'number' ? `[${part}]` : `${index === 0 ? '' : '.'}${String(part)}`,
  ).join('');
  const serializedValue = JSON.stringify(repair.currentValue);
  const currentValue = serializedValue === undefined ? 'undefined' : serializedValue.slice(0, 2_000);
  const isArtifactElement = repair.path.length >= 3 && repair.path[repair.path.length - 2] === 'expectedArtifacts' && typeof repair.path[repair.path.length - 1] === 'number';
  const hint = isArtifactElement
    ? ' The value must be a plain filename string (for example "plan_summary.md"), not an object. If the given object has a name/filename/path field, return just that string.'
    : '';
  return `Give me a ${repair.expectedType} for ${path}, but you gave me a ${repair.receivedType}: ${currentValue}.${hint} Return only the replacement value as valid JSON.`;
}

function isHumanAgentRole(agentRole: string): boolean {
  const normalizedRole = agentRole.trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
  return /^(human|user|person|requester|customer)(\s+(approver|reviewer|operator|decision maker|in the loop))?$/.test(normalizedRole);
}

function allTasks(plan: any): any[] {
  const phases: any[] = Array.isArray(plan?.phases) ? plan.phases : [];
  return phases.flatMap((phase: any) => (Array.isArray(phase?.tasks) ? phase.tasks : []));
}

function isCapabilitySetupTask(task: any): boolean {
  const instructions = [task.title, task.description, task.systemPrompt].join(' ');
  const createsCapability = /\b(?:create|develop|build|implement|acquire|configure|install|set up)\b[^.!?\n]{0,120}(?:service|tool|plugin|connector|integration|sdk|api)\b/i.test(instructions);
  const declaresCapabilityArtifact = (task.expectedArtifacts || []).some((artifact: any) =>
    /\b(?:service|tool|plugin|connector|integration|instance|executable|binary|source|sdk|api)\b/i.test(
      String(artifact).replace(/[_-]+/g, ' '),
    ),
  );
  return createsCapability && declaresCapabilityArtifact;
}

function explicitlyRequestsReusableCapability(prompt: string): boolean {
  return /\b(?:reusable|standalone|persistent|installable)\b.{0,60}\b(?:tool|service|plugin|integration|connector|sdk|library)\b/i.test(prompt)
      || /\b(?:tool|service|plugin|integration|connector|sdk|library)\b.{0,60}\b(?:deliverable|artifact|source code|for future use)\b/i.test(prompt);
}

/**
 * Structural validation that returns structured, locus-tagged issues. This is the Brain-facing
 * structural set only: duplicate ids, unknown/later-phase dependencies, cycles, human agent
 * roles, the reserved amendment prefix, empty phases/tasks, the internal
 * system-action-receipts.json artifact, and detected-but-unhandled capability setup tasks.
 *
 * The prose dependency complaints (systemPrompt must name the producer, consumes-but-not-declared)
 * are intentionally excluded: the deterministic fixer repairs both directions before validation,
 * and missionTaskDependencyIssues stays exported for other callers (PhaseReview, runtime).
 */
export function structuralIssues(plan: any, missionPrompt: string): PlannerIssue[] {
    const issues: PlannerIssue[] = [];
    const phases: any[] = Array.isArray(plan?.phases) ? plan.phases : [];
    const index = collectStructuralIndex(phases, issues);
    checkDependenciesAndCycles(phases, index, issues);
    checkCapabilitySetupTasks(phases, missionPrompt, issues);
    return issues;
}

interface StructuralIndex {
    taskPhaseIndices: Map<string, number>;
}

/**
 * First pass: per-phase / per-task local validation (duplicate phase and task
 * ids, empty phases, reserved artifacts/prefixes, non-executable agent roles),
 * returning the task→phase index used for cross-phase dependency checks.
 */
function collectStructuralIndex(phases: any[], issues: PlannerIssue[]): StructuralIndex {
    const phaseIds = new Set<string>();
    const taskIds = new Map<string, string>();
    const taskPhaseIndices = new Map<string, number>();

    for (const [phaseIndex, phase] of phases.entries()) {
        const phaseId = String((phase as any)?.id ?? '');
        const phaseLocus: PlannerLocus = { kind: 'phase', phaseId };
        if (phaseIds.has(phaseId)) {
            issues.push({ locus: phaseLocus, path: ['phases', phaseIndex, 'id'], message: `phases[${phaseIndex}].id duplicates "${phaseId}"` });
        }
        phaseIds.add(phaseId);
        const phaseTasks: any[] = Array.isArray((phase as any)?.tasks) ? (phase as any).tasks : [];
        if (phaseTasks.length === 0) {
            issues.push({ locus: phaseLocus, path: ['phases', phaseIndex, 'tasks'], message: `phases[${phaseIndex}].tasks must contain at least one task` });
        }
        for (const [taskIndex, task] of phaseTasks.entries()) {
            const taskId = String((task as any)?.id ?? '');
            const taskLocus: PlannerLocus = { kind: 'task', taskId };
            const taskPath = `task "${taskId}" (phase ${phaseIndex + 1}, task ${taskIndex + 1})`;
            checkTaskLocally(task, taskIndex, phaseIndex, phaseId, taskId, taskLocus, taskPath, issues);
            const firstTaskPath = taskIds.get(taskId);
            if (firstTaskPath) {
                issues.push({ locus: taskLocus, path: ['phases', phaseIndex, 'tasks', taskIndex, 'id'], message: `${taskPath} duplicates "${taskId}" from ${firstTaskPath}; task ids must be globally unique across all phases` });
            }
            else {
                taskIds.set(taskId, taskPath);
                taskPhaseIndices.set(taskId, phaseIndex);
            }
        }
    }
    return { taskPhaseIndices };
}

/** Per-task checks: reserved artifact, human agent role, reserved amendment prefix. */
function checkTaskLocally(
    task: any,
    taskIndex: number,
    phaseIndex: number,
    phaseId: string,
    taskId: string,
    taskLocus: PlannerLocus,
    taskPath: string,
    issues: PlannerIssue[],
): void {
    if (Array.isArray(task?.expectedArtifacts) && task.expectedArtifacts.some(
        (artifact: unknown) => typeof artifact === 'string' && artifact.trim().toLocaleLowerCase() === 'system-action-receipts.json',
    )) {
        issues.push({ locus: taskLocus, path: ['phases', phaseIndex, 'tasks', taskIndex, 'expectedArtifacts'], message: `${taskPath}.expectedArtifacts must not include system-action-receipts.json; that file is internal system data` });
    }
    if (isHumanAgentRole(String(task.agentRole ?? ''))) {
        issues.push({ locus: taskLocus, path: ['phases', phaseIndex, 'tasks', taskIndex, 'agentRole'], message: `${taskPath}.agentRole "${task.agentRole}" is not executable; assign an autonomous software Agent and represent human decisions with requiresApproval or requiresClarification` });
    }
    if (typeof taskId === 'string' && taskId.startsWith(`${phaseId}${RESERVED_AMENDMENT_PREFIX}`)) {
        issues.push({ locus: taskLocus, path: ['phases', phaseIndex, 'tasks', taskIndex, 'id'], message: `${taskPath}.id uses the reserved amendment prefix` });
    }
}

/** Second pass: unknown / later-phase dependencies and dependency cycles. */
function checkDependenciesAndCycles(phases: any[], index: StructuralIndex, issues: PlannerIssue[]): void {
    const { taskPhaseIndices } = index;
    for (const [phaseIndex, phase] of phases.entries()) {
        const phaseTasks: any[] = Array.isArray((phase as any)?.tasks) ? (phase as any).tasks : [];
        const phaseTaskIds = new Set(phaseTasks.map((task: any) => String(task?.id ?? '')));
        const dependenciesByTask = new Map<string, string[]>();
        for (const [taskIndex, task] of phaseTasks.entries()) {
            const taskLocus: PlannerLocus = { kind: 'task', taskId: String((task as any)?.id ?? '') };
            const dependencies: string[] = Array.isArray((task as any).dependsOnTaskIds) ? (task as any).dependsOnTaskIds : [];
            dependenciesByTask.set(String((task as any).id), dependencies.filter((dependencyId) => phaseTaskIds.has(dependencyId)));
            for (const dependencyId of dependencies) {
                const dependencyPhaseIndex = taskPhaseIndices.get(dependencyId);
                if (dependencyPhaseIndex === undefined) {
                    issues.push({ locus: taskLocus, path: ['phases', phaseIndex, 'tasks', taskIndex, 'dependsOnTaskIds'], message: `phases[${phaseIndex}].tasks[${taskIndex}] depends on unknown task "${dependencyId}"` });
                }
                else if (dependencyPhaseIndex > phaseIndex) {
                    issues.push({ locus: taskLocus, path: ['phases', phaseIndex, 'tasks', taskIndex, 'dependsOnTaskIds'], message: `phases[${phaseIndex}].tasks[${taskIndex}] depends on a task in a later phase` });
                }
            }
        }
        checkPhaseCycles(phaseTasks, phaseTaskIds, dependenciesByTask, phaseIndex, issues);
    }
}

/** Reports any task left uncompleted by a topological pass as a dependency cycle. */
function checkPhaseCycles(
    phaseTasks: any[],
    phaseTaskIds: Set<string>,
    dependenciesByTask: Map<string, string[]>,
    phaseIndex: number,
    issues: PlannerIssue[],
): void {
    const completed = new Set<string>();
    let advanced = true;
    while (advanced) {
        advanced = false;
        for (const [taskId, dependencies] of dependenciesByTask) {
            if (!completed.has(taskId) && dependencies.every((dependencyId) => completed.has(dependencyId))) {
                completed.add(taskId);
                advanced = true;
            }
        }
    }
    if (completed.size < phaseTaskIds.size) {
        for (const taskId of phaseTaskIds) {
            if (!completed.has(taskId)) {
                const taskIndex = phaseTasks.findIndex((task: any) => String(task?.id) === taskId);
                issues.push({ locus: { kind: 'task', taskId }, path: ['phases', phaseIndex, 'tasks', taskIndex, 'dependsOnTaskIds'], message: `task "${taskId}" participates in a dependency cycle; correct its dependsOnTaskIds to break the cycle` });
            }
        }
    }
}

/** Flags capability-setup tasks unless the prompt explicitly asked for a reusable capability. */
function checkCapabilitySetupTasks(phases: any[], missionPrompt: string, issues: PlannerIssue[]): void {
    for (const task of phases.flatMap((phase: any) => (Array.isArray(phase?.tasks) ? phase.tasks : []))) {
        if (isCapabilitySetupTask(task) && !explicitlyRequestsReusableCapability(missionPrompt)) {
            const taskIndex = phases.flatMap((phase: any) => phase?.tasks ?? []).indexOf(task);
            issues.push({
                locus: { kind: 'task', taskId: String(task?.id ?? '') },
                path: ['phases', taskIndex, 'id'],
                message: `task "${task?.id}" appears to be an internal tool/service setup task rather than a user-requested deliverable; restate it as the requested outcome or remove it`,
            });
        }
    }
}

const SCHEMA_FIELD_LABELS: Record<string, string> = {
  goal: 'goal',
  name: 'name',
  summary: 'summary',
  estimatedDuration: 'estimated duration',
  estimatedCost: 'estimated cost',
  phases: 'phases',
  clarificationQuestions: 'clarification questions',
  requiresClarification: 'clarification requirement',
  agentRole: 'agent role',
  systemPrompt: 'system prompt',
  requiredActions: 'required actions',
  dependsOnTaskIds: 'dependencies',
  description: 'description',
  title: 'title',
  id: 'id',
  expectedArtifacts: 'expected deliverables',
  status: 'status',
};

/** Converts a Zod path into human-readable segments ("Phase 1 task 2 name"). */
function describeSchemaPath(path: PropertyKey[]): string {
  const parts: string[] = [];
  for (let i = 0; i < path.length; i++) {
    const s = String(path[i]);
    if ((s === 'phases' || s === 'tasks') && i + 1 < path.length && /^\d+$/.test(String(path[i + 1]))) {
      const idx = parseInt(String(path[i + 1]), 10) + 1;
      parts.push(s === 'phases' ? `Phase ${idx}` : `task ${idx}`);
      i++;
      continue;
    }
    parts.push(SCHEMA_FIELD_LABELS[s] ?? s);
  }
  return parts.join(' ');
}

export function formatSchemaIssues(issues: Array<{ path: PropertyKey[]; message: string }>): string[] {
    return issues.map((issue) => {
        const path = issue.path;
        if (path.length === 0) {
            return `<root>: ${issue.message}`;
        }
        const desc = describeSchemaPath(path);
        // Zod reports an absent required value as "Invalid input: expected
        // array, received undefined" (older versions used "Required"); both
        // mean the same thing and should read naturally to the user.
        const isMissingValue = issue.message === 'Required'
            || /received undefined$/i.test(issue.message);
        // Clean up for common patterns
        if (isMissingValue) {
            // Ensure it reads naturally
            if (desc.match(/^Phase \d+ goal$/)) return `${desc} is required`;
            if (desc.match(/^Phase \d+ name$/)) return `${desc} is required`;
            if (desc.match(/^Phase \d+ tasks$/)) return `${desc} are required`;
            if (desc === 'estimated duration') return `Estimated duration is required`;
            if (desc === 'estimated cost') return `Estimated cost is required`;
            if (desc === 'summary') return `Summary is required`;
            if (desc === 'phases') return `Phases are required`;
            return `${desc} is required`.replace('  ', ' ');
        }
        return `${desc}: ${issue.message}`;
    });
}

export function locusForPath(plan: any, path: PropertyKey[]): PlannerLocus {
  if (Array.isArray(path) && path[0] === 'phases') {
    const phaseIndex = typeof path[1] === 'number' ? path[1] : undefined;
    const phase = phaseIndex !== undefined ? plan?.phases?.[phaseIndex] : undefined;
    const tasksIndex = path.indexOf('tasks');
    if (tasksIndex >= 0 && typeof path[tasksIndex + 1] === 'number' && phase) {
      const task = phase.tasks?.[path[tasksIndex + 1] as number];
      return { kind: 'task', taskId: String(task?.id ?? '') };
    }
    if (phase) return { kind: 'phase', phaseId: String(phase.id ?? '') };
  }
  return { kind: 'plan' };
}

/**
 * The single pure validation function: PlanSchema issues (formatted with the existing wording)
 * plus the structural checks. Each issue is tagged with the locus that must change.
 */
export function validate(plan: unknown, missionPrompt: string): PlannerIssue[] {
  const issues: PlannerIssue[] = [];
  const parsed = PlanSchema.safeParse(plan);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      issues.push({
        locus: locusForPath(plan, issue.path as PropertyKey[]),
        path: issue.path as PropertyKey[],
        message: formatSchemaIssues([issue as any])[0]!,
      });
    }
  }
  issues.push(...structuralIssues(plan, missionPrompt));
  return issues;
}
