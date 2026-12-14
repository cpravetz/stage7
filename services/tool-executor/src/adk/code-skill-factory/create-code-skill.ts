import { Tool, SchemaRecord, SkillTrigger } from '../../types'
import { CodeSkillManifest, CreateCodeSkillOptions } from './types'
import { resolveSchemaVersion } from '../schema-version'

export function createCodeSkill(options: CreateCodeSkillOptions): Tool {
  const now = new Date()
  const manifest: Record<string, unknown> = {
    language: options.manifest.language ?? 'javascript',
    entrypoint: options.manifest.entrypoint ?? 'index.js',
    sourceCode: options.manifest.sourceCode,
  }

  if (options.manifest.configSchema !== undefined) {
    manifest.configSchema = options.manifest.configSchema
  }

  for (const [key, value] of Object.entries(options.manifest)) {
    if (
      key !== 'language' &&
      key !== 'entrypoint' &&
      key !== 'sourceCode' &&
      key !== 'configSchema'
    ) {
      manifest[key] = value
    }
  }

  const tool: Tool = {
    id: options.id,
    name: options.name,
    description: options.description,
    type: 'code',
    manifest,
    inputSchema: options.inputSchema,
    outputSchema: options.outputSchema,
    ...(options.configSchema ? { configSchema: options.configSchema } : {}),
    createdAt: now,
    updatedAt: now,
    triggers: options.triggers,
    confirmBeforeSend: options.confirmBeforeSend,
    sideEffectClass: options.sideEffectClass,
    domainKnowledge: options.domainKnowledge,
    isSkill: options.isSkill,
    schemaVersion: resolveSchemaVersion(options.schemaVersion),
  };

  return tool;
}
