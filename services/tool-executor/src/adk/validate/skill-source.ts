import * as fs from 'fs';
import * as path from 'path';
import type { Tool } from '../../types';
import type { AssistantBlueprint } from '../types';

const SKILL_SOURCE_EXTENSIONS = ['.ts', '.js'];

/**
 * Whether a Skill's source declares `emitEvent` itself.
 *
 * Read from the source rather than the constructed Skill, for the same reason the
 * manual-gate check does: the runtime derives an event id when none is declared,
 * so the object on disk cannot distinguish an author's choice from a derived
 * default.
 */
const DECLARES_EMIT_EVENT = /\bemitEvent\s*:/;

export function declaresEmitEvent(source: string): boolean {
  return DECLARES_EMIT_EVENT.test(source);
}

export function readSkillSource(root: string, skillId: string): { text: string; file?: string } {
  for (const folder of ['skills', 'tools']) {
    for (const extension of SKILL_SOURCE_EXTENSIONS) {
      const relative = path.join(folder, `${skillId}${extension}`);
      const absolute = path.join(root, relative);
      if (!fs.existsSync(absolute)) continue;
      try {
        return { text: fs.readFileSync(absolute, 'utf8'), file: relative };
      } catch {
        continue;
      }
    }
  }
  return { text: '' };
}

/** Whether an `aid` Skill's config points at an outbound delivery system. */
export function looksLikeItDelivers(skill: Tool): boolean {
  const manifest = (skill.manifest ?? {}) as Record<string, unknown>;
  const system = typeof manifest.system === 'string' ? manifest.system : '';
  const vendor = typeof manifest.vendor === 'string' ? manifest.vendor : '';
  return Boolean(system || vendor);
}

/** Whether any canonical Skill in the Assistant delegates to this tool id. */
export function referencedByCanonicalSkill(blueprint: AssistantBlueprint, toolId: string): boolean {
  return blueprint.canonicalSkills.some((skill) => {
    const declared = (skill.manifest as Record<string, any> | undefined)?.lowerOrderTools;
    if (Array.isArray(declared) && declared.includes(toolId)) return true;
    const source = readSkillSource(blueprint.root, skill.id).text;
    return source.includes(toolId);
  });
}
