import type { Tool } from '../../types';
import { expectedSubfolder, inspectLayout } from '../blueprint';
import type { AssistantBlueprint } from '../types';
import { validateSkill } from './skill-validator';
import { readSkillSource } from './skill-source';
import type { RuleId, ValidationFinding, ValidationReport } from './types';

export interface ValidateBlueprintOptions {
  layout?: ReturnType<typeof inspectLayout>;
  producibleEventIds?: Set<string>;
  eventProducers?: Map<string, Tool[]>;
}

/**
 * Validates one Assistant blueprint against every checklist rule.
 */
export function validateBlueprint(
  blueprint: AssistantBlueprint,
  options: ValidateBlueprintOptions = {},
): ValidationReport {
  const assistantId = blueprint.manifest.id;
  const findings: ValidationFinding[] = [];
  const add = (
    rule: RuleId,
    severity: 'error' | 'warning',
    location: string,
    message: string,
  ): void => {
    findings.push({ rule, severity, assistantId, location, message });
  };

  const layout = options.layout ?? inspectLayout(blueprint.root);
  for (const folder of layout.missing) {
    add('folder-isolation', 'error', `${folder}/`, `folder is required by the ADK layout but does not exist`);
  }

  const skills = [...blueprint.canonicalSkills, ...blueprint.lowerOrderTools];

  if (blueprint.knowledgeFiles.length !== blueprint.manifest.domainKnowledgeFiles.length) {
    add(
      'manifest-integrity',
      'error',
      'assistant.json.domainKnowledgeFiles',
      'lists a domain knowledge file that could not be resolved on disk',
    );
  }

  for (const skill of skills) {
    const source = readSkillSource(blueprint.root, skill.id);
    const sourceFile = source.file ?? `${expectedSubfolder(skill.isSkill === true)}/${skill.id}.ts`;
    validateSkill({
      blueprint,
      skill,
      assistantId,
      source,
      sourceFile,
      findings,
      producibleEventIds: options.producibleEventIds,
      eventProducers: options.eventProducers,
      add,
    });
  }

  const ids = new Set<string>();
  for (const skill of skills) {
    if (ids.has(skill.id)) {
      add('explicit-isSkill', 'error', skill.id, 'duplicate Skill id inside this Assistant');
    }
    ids.add(skill.id);
  }

  return {
    assistantId,
    root: blueprint.root,
    findings,
    skillCount: skills.length,
    canonicalCount: blueprint.canonicalSkills.length,
    toolCount: blueprint.lowerOrderTools.length,
    ok: findings.every((finding) => finding.severity !== 'error'),
  };
}
