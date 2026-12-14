import type { Tool } from '../../types';
import { isSchemaProperty } from './schema-utils';

const SECRET_NAME_PATTERN = /(api[-_]?key|token|secret|password|passwd|credential|private[-_]?key|client[-_]?secret)/i;

/**
 * A config property whose name says it is a credential must be flagged
 * `isSecret: true`, so the value is routed to the Secrets Service instead of
 * being written to Mongo next to the rest of the configuration (checklist §7).
 */
export function secretFlaggingFindings(skill: Tool, sourceFile: string): Array<{ location: string; message: string }> {
  const configSchema = skill.configSchema as Record<string, any> | undefined;
  if (!isSchemaProperty(configSchema) || !isSchemaProperty(configSchema.properties)) return [];

  const findings: Array<{ location: string; message: string }> = [];
  for (const [key, raw] of Object.entries(configSchema.properties)) {
    if (!isSchemaProperty(raw)) continue;
    const looksSecret = SECRET_NAME_PATTERN.test(key) || raw.sensitive === true || raw.format === 'password';
    if (!looksSecret) continue;
    if (raw.isSecret === true) continue;
    findings.push({
      location: `${sourceFile}.configSchema.properties.${key}`,
      message:
        'looks like a credential but is not marked isSecret:true, so it would be persisted to Mongo instead of the stage7 Secrets Service',
    });
  }
  return findings;
}
