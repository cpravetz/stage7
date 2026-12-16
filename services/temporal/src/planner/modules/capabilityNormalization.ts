import { Plan, Task } from '@stage7/shared';
import { logger } from '@stage7/shared';

export function explicitlyRequestsReusableCapability(prompt: string): boolean {
    return /\b(?:reusable|standalone|persistent|installable)\b.{0,60}\b(?:tool|service|plugin|integration|connector|sdk|library)\b/i.test(prompt)
        || /\b(?:tool|service|plugin|integration|connector|sdk|library)\b.{0,60}\b(?:deliverable|artifact|source code|for future use)\b/i.test(prompt);
}
export function isCapabilitySetupTask(task: Task): boolean {
    const instructions = [task.title, task.description, task.systemPrompt].join(' ');
    const createsCapability = /\b(?:create|develop|build|implement|acquire|configure|install|set up)\b[^.!?\n]{0,120}(?:service|tool|plugin|connector|integration|sdk|api)\b/i.test(instructions);
    const declaresCapabilityArtifact = (task.expectedArtifacts || []).some((artifact) =>
        /\b(?:service|tool|plugin|connector|integration|instance|executable|binary|source|sdk|api)\b/i.test(
            String(artifact).replace(/[_-]+/g, ' '),
        ),
    );
    return createsCapability && declaresCapabilityArtifact;
}
export function removeCapabilityPrerequisite(instructions: string): string {
    const prefix = /^\s*(?:given|use|using)\s+(.+?)\s+(?:to|,)\s+/i.exec(instructions);
    if (prefix && /(?:service|tool|plugin|integration|instance)/i.test(prefix[1] || '')) {
        return instructions.slice(prefix[0].length).trim();
    }
    return instructions
        .replace(/\b(?:consume|use)\s+(?:the\s+)?output\s+from\s+task\s+[a-z0-9_-]+[^.!?\n]*[.!?]?/gi, '')
        .trim();
}
export function removeCapabilityReferences(text: string): string {
    return text
        .replace(
            /\buse\s+(?:the\s+)?(?:[\w-]+\s+){0,5}(?:tool|service|plugin|connector|integration)\b/gi,
            'perform the requested operation using available capabilities',
        )
        .replace(
            /\b(using|via|through)\s+(?:the\s+)?(?:[\w-]+\s+){0,5}(?:tool|service|plugin|connector|integration)\b/gi,
            '',
        )
        .replace(
            /\b(?:the\s+)?(?:[\w-]+\s+){0,5}(?:tool|service|plugin|connector|integration)(?:['’]s)?\s+output\b/gi,
            'the action result',
        )
        .replace(/\s{2,}/g, ' ')
        .trim();
}
export function isInternalActionArtifact(artifact: string): boolean {
    return /(?:^|[-_ ])(?:action[-_ ]?)?(?:receipt|confirmation|execution[-_ ]?(?:outcome|result)|send[-_ ]status)(?:$|[-_ ])/i.test(artifact);
}
/**
 * Conservatively folds intermediate capability/tool setup tasks into the operational task that
 * depends on them, so the plan describes the requested outcome rather than implementation steps.
 *
 * Only the unambiguous case is mutated: a capability setup task that an operational task depends
 * on is removed and the operational task is rewritten to drop capability/tool references. This
 * never collapses a multi-task plan into a single task. Any other detected setup task (one that
 * no operational task depends on) is left untouched and reported via `unhandledSetupTaskIds` so
 * validate() can raise a task-locus issue for targeted Brain remediation.
 */
export function normalizeCapabilitySetupTasks(
  plan: Plan,
  missionGoal: string,
): { removedCount: number; unhandledSetupTaskIds: string[] } {
  if (explicitlyRequestsReusableCapability(missionGoal)) return { removedCount: 0, unhandledSetupTaskIds: [] };
  if (!Array.isArray(plan.phases)) return { removedCount: 0, unhandledSetupTaskIds: [] };

  const tasks = plan.phases.flatMap((phase) => phase.tasks || []);
  const setupTaskIds = new Set(tasks.filter(isCapabilitySetupTask).map((task) => task.id));
  if (setupTaskIds.size === 0) return { removedCount: 0, unhandledSetupTaskIds: [] };

  const outcomeInstruction = 'Complete the requested outcome rather than stopping after planning or preparing it, and verify the actual result.';
  const operationalTasks = tasks.filter((task) =>
    !setupTaskIds.has(task.id)
    && (task.dependsOnTaskIds || []).some((dependencyId) => setupTaskIds.has(dependencyId))
    && /\b(?:send|email|text|sms|publish|submit|post|book|schedule|pay|transfer|notify|upload|deploy|file)\b/i.test(
      `${task.title} ${task.description} ${task.systemPrompt}`,
    ),
  );
  const removedSetupTaskIds = new Set(
    operationalTasks.flatMap((task) => (task.dependsOnTaskIds || []).filter((dependencyId) => setupTaskIds.has(dependencyId))),
  );
  const unhandledSetupTaskIds = [...setupTaskIds].filter((id) => !removedSetupTaskIds.has(id));
  if (removedSetupTaskIds.size === 0) return { removedCount: 0, unhandledSetupTaskIds };

  for (const task of operationalTasks) {
    task.dependsOnTaskIds = (task.dependsOnTaskIds || []).filter((dependencyId) => !removedSetupTaskIds.has(dependencyId));
    task.title = removeCapabilityReferences(removeCapabilityPrerequisite(task.title));
    task.description = removeCapabilityReferences(removeCapabilityPrerequisite(task.description));
    task.systemPrompt = `${removeCapabilityReferences(removeCapabilityPrerequisite(task.systemPrompt))} ${outcomeInstruction}`.trim();
    task.expectedArtifacts = (task.expectedArtifacts || []).filter((artifact) => !isInternalActionArtifact(artifact));
  }

  for (const phase of plan.phases) {
    phase.tasks = phase.tasks.filter((task) => !removedSetupTaskIds.has(task.id));
  }
  plan.phases = plan.phases.filter((phase) => phase.tasks.length > 0);
  for (const phase of plan.phases) {
    phase.name = removeCapabilityReferences(phase.name);
    phase.goal = removeCapabilityReferences(phase.goal);
  }
  if (/\b(?:create|build|develop|acquire|install)\b.{0,100}\b(?:tool|service|plugin|connector|integration)\b/i.test(plan.summary)) {
    plan.summary = plan.phases.flatMap((phase) => phase.tasks.map((task) => task.title)).join('; ');
  }
  logger.info(
    { removedTaskIds: [...removedSetupTaskIds], updatedTaskIds: operationalTasks.map((task) => task.id) },
    'Removed intermediate setup tasks so the plan describes requested outcomes rather than implementation steps',
  );
  return { removedCount: removedSetupTaskIds.size, unhandledSetupTaskIds };
}
