import type { Tool } from '../../types';
import { TOOL_SIDE_EFFECT_CLASSES, type ToolSideEffectClass } from '../contracts';
import { altersData, completionEventId, hasDeclaredEvent } from '../events';
import { validateNativeTriggers } from '../triggers';
import type { AssistantBlueprint } from '../types';
import { scanForEnvVars } from './env-vars';
import { walkSchema } from './routing-enum';
import { isSchemaProperty } from './schema-utils';
import { secretFlaggingFindings } from './secret-flagging';
import { declaresEmitEvent, referencedByCanonicalSkill } from './skill-source';
import { validateSkillTriggers } from './trigger-validator';
import type { AddValidationFinding, ValidationFinding } from './types';

export interface SkillValidationContext {
  blueprint: AssistantBlueprint;
  skill: Tool;
  assistantId: string;
  source: { text: string; file?: string };
  sourceFile: string;
  findings: ValidationFinding[];
  producibleEventIds?: Set<string>;
  eventProducers?: Map<string, Tool[]>;
  add: AddValidationFinding;
}

function validateSkillDeclarations(ctx: SkillValidationContext): void {
  const { skill, source, sourceFile, add } = ctx;

  for (const finding of scanForEnvVars(source.text, sourceFile)) {
    add(
      'env-var-leak',
      'error',
      `${sourceFile}:${finding.line}`,
      `reads process.env.${finding.name}; Assistant configuration must come from configSchema (persisted to Mongo) or from a property marked isSecret (routed to the stage7 Secrets Service)`,
    );
  }

  if (skill.isSkill !== true && skill.isSkill !== false) {
    add('explicit-isSkill', 'error', sourceFile, 'does not declare isSkill explicitly');
  }

  const declaredVersion = (skill as any).schemaVersion;
  if (typeof declaredVersion !== 'number' || !Number.isInteger(declaredVersion) || declaredVersion < 1) {
    add(
      'schema-versioned',
      'error',
      sourceFile,
      'must declare an integer schemaVersion for its input, config and output schemas',
    );
  }

  // A misspelled side-effect class must not silently fall back to the safe
  // default: the author meant `read` and would get `external-side-effect`
  // retry behavior instead. Absent is fine (default applies).
  const declaredSideEffectClass = (skill as { sideEffectClass?: string }).sideEffectClass;
  if (declaredSideEffectClass !== undefined && !TOOL_SIDE_EFFECT_CLASSES.includes(declaredSideEffectClass as ToolSideEffectClass)) {
    add(
      'invalid-side-effect-class',
      'error',
      sourceFile,
      `declares sideEffectClass '${declaredSideEffectClass}'; expected one of ${TOOL_SIDE_EFFECT_CLASSES.join(', ')}`,
    );
  }

  // Only an Overview-panel capability needs an entry point of its own; a
  // lower-order tool is reached by delegation.
  for (const issue of validateNativeTriggers(skill.id, skill.triggers, {
    requiresEntryPoint: skill.isSkill === true,
  })) {
    add('native-triggers', 'error', sourceFile, issue.message);
  }
}

function validateSkillEmitEvents(ctx: SkillValidationContext): void {
  const { skill, assistantId, source, sourceFile, add } = ctx;

  // A Skill that changes something should say so. It does get an event either
  // way — the runtime derives `<assistant>.<skill>.completed` for every run — but
  // a declared id is what downstream Skills and operators key off, and a derived
  // one only says "this run finished".
  // A declaration is only real if it reaches the manifest the runtime reads.
  // Reading the built Skill rather than the file text matters twice over: the
  // source lookup is keyed on filename == skill id, so a Skill whose file is
  // named differently reads as `''` and was reported as declaring nothing; and
  // a factory that accepts `emitEvent` without forwarding it into the manifest
  // produces a declaration that is present in the file and announced by
  // nothing. Both are silent failures that source-text matching cannot see.
  const declaresInSource = declaresEmitEvent(source.text);
  const announcesDeclaredEvent = hasDeclaredEvent(skill);

  if (declaresInSource && !announcesDeclaredEvent) {
    add(
      'declared-emit-event-unreachable',
      'warning',
      sourceFile,
      'declares emitEvent in source, but the built Skill does not carry it, so the event is never ' +
        'announced. Pass emitEvent to the factory in a position it forwards into the manifest.',
    );
  }

  if (altersData(skill) && !announcesDeclaredEvent) {
    add(
      'emit-event-declared',
      'warning',
      sourceFile,
      `alters data but declares no emitEvent; it emits only the derived "${completionEventId(assistantId, skill.id)}". ` +
        'Declare emitEvent if another Skill or an operator should react to this specific change.',
    );
  }

  if (skill.isSkill === true) {
    const label = (skill.manifest as Record<string, unknown> | undefined)?.actionLabel;
    if (typeof label !== 'string' || label.trim() === '') {
      add(
        'overview-action',
        'warning',
        sourceFile,
        'mounts an Overview panel but declares no actionLabel; the button falls back to the Skill name',
      );
    }
  }

}

function validateSkillSchemas(ctx: SkillValidationContext): void {
  const { skill, assistantId, sourceFile, findings } = ctx;

  for (const key of ['inputSchema', 'configSchema'] as const) {
    const schema = (skill as any)[key];
    if (!isSchemaProperty(schema)) continue;
    walkSchema(schema, [key], {
      schema,
      path: sourceFile,
      skillId: skill.id,
      assistantId,
      findings,
    });
  }
}

function validateSkillSecretsAndReferences(ctx: SkillValidationContext): void {
  const { blueprint, skill, sourceFile, add } = ctx;

  for (const gate of secretFlaggingFindings(skill, sourceFile)) {
    add('secret-flagging', 'error', gate.location, gate.message);
  }

  if (skill.isSkill === false) {
    // A lower-order tool must be reachable from a Skill that owns the
    // conversation, or nothing the user can start ever reaches it. `toolId`
    // is reported because that is the field to add.
    const reachable = referencedByCanonicalSkill(blueprint, skill.id);
    if (!reachable) {
      add(
        'unreferenced-lower-order-tool',
        'warning',
        sourceFile,
        'is a lower-order tool that no higher-order Skill in this Assistant references',
      );
    }
  }
}

/**
 * Validates one Skill against the per-Skill checklist rules, in the original
 * finding order: declarations, triggers, emit/overview, routing enums,
 * secret flagging, then lower-order reachability.
 */
export function validateSkill(ctx: SkillValidationContext): void {
  validateSkillDeclarations(ctx);
  validateSkillTriggers({
    skill: ctx.skill,
    assistantId: ctx.assistantId,
    sourceFile: ctx.sourceFile,
    producibleEventIds: ctx.producibleEventIds,
    eventProducers: ctx.eventProducers,
    add: ctx.add,
  });
  validateSkillEmitEvents(ctx);
  validateSkillSchemas(ctx);
  validateSkillSecretsAndReferences(ctx);
}
