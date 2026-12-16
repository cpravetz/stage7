import { Collection } from 'mongodb';
import { AssistantDefinition, AssistantTemplate, AssistantRuntimeConfig } from '@stage7/shared';
import { MongoCollections } from './connection';
import { stripMongoId } from './serialization';
import { logger } from '@stage7/shared';

export async function saveAssistant(
  collections: MongoCollections,
  definition: AssistantDefinition
): Promise<AssistantDefinition> {
  const now = new Date();
  const existing = await collections.assistants.findOne({ id: definition.id } as any);
  const { model, ...rest } = definition as any;
  const assistant: AssistantDefinition = {
    ...(rest as any),
    createdAt: (existing as any)?.createdAt || definition.createdAt || now,
    updatedAt: now,
  } as any;
  await collections.assistants.replaceOne({ id: assistant.id } as any, assistant as any, { upsert: true });
  logger.debug({ assistantId: definition.id }, 'Assistant saved');
  return assistant;
}

export async function getAssistant(
  collections: MongoCollections,
  id: string
): Promise<AssistantDefinition | undefined> {
  const result = await collections.assistants.findOne({ id } as any);
  return result ?? undefined;
}

export async function listAssistants(
  collections: MongoCollections,
  tenantId?: string
): Promise<AssistantDefinition[]> {
  const query: Record<string, string> = tenantId ? { tenantId } : {};
  const results = await collections.assistants.find(query as any).toArray();
  return results.map((r) => stripMongoId<AssistantDefinition>(r));
}

export async function deleteAssistant(
  collections: MongoCollections,
  id: string
): Promise<boolean> {
  const result = await collections.assistants.deleteOne({ id } as any);
  await collections.assistantRuntimes.deleteOne({ _id: id } as any);
  const existed = result.deletedCount > 0;
  if (existed) logger.debug({ assistantId: id }, 'Assistant deleted');
  return existed;
}

export async function saveAssistantRuntime(
  collections: MongoCollections,
  assistantId: string,
  config: AssistantRuntimeConfig
): Promise<void> {
  const doc = { ...config, _id: assistantId } as any;
  await collections.assistantRuntimes.replaceOne({ _id: assistantId } as any, doc, { upsert: true });
  logger.debug({ assistantId }, 'Assistant runtime saved');
}

export async function getAssistantRuntime(
  collections: MongoCollections,
  assistantId: string
): Promise<AssistantRuntimeConfig | undefined> {
  const result = await collections.assistantRuntimes.findOne({ _id: assistantId } as any);
  return result ? stripMongoId<AssistantRuntimeConfig>(result) : undefined;
}

export async function listAssistantRuntimes(
  collections: MongoCollections
): Promise<AssistantRuntimeConfig[]> {
  const results = await collections.assistantRuntimes.find({}).toArray();
  return results.map((r) => stripMongoId<AssistantRuntimeConfig>(r));
}

export async function saveTemplate(
  collections: MongoCollections,
  template: AssistantTemplate
): Promise<AssistantTemplate> {
  const now = new Date();
  const existing = await collections.assistantTemplates.findOne({ id: template.id } as any);
  const saved: AssistantTemplate = {
    ...template,
    createdAt: (existing as any)?.createdAt || template.createdAt || now,
    updatedAt: now,
  };
  await collections.assistantTemplates.replaceOne({ id: saved.id } as any, saved as any, { upsert: true });
  logger.debug({ templateId: template.id }, 'Assistant template saved');
  return saved;
}

export async function getTemplate(
  collections: MongoCollections,
  id: string
): Promise<AssistantTemplate | undefined> {
  const result = await collections.assistantTemplates.findOne({ id } as any);
  return result ?? undefined;
}

export async function listTemplates(
  collections: MongoCollections
): Promise<AssistantTemplate[]> {
  const results = await collections.assistantTemplates.find({}).toArray();
  return results.map((r) => stripMongoId<AssistantTemplate>(r));
}

export async function deleteTemplate(
  collections: MongoCollections,
  id: string
): Promise<boolean> {
  const result = await collections.assistantTemplates.deleteOne({ id } as any);
  const existed = result.deletedCount > 0;
  if (existed) logger.debug({ templateId: id }, 'Assistant template deleted');
  return existed;
}
