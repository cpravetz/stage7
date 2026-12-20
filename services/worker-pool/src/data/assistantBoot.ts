import type { AssistantDefinition } from '@stage7/shared';
import { logger } from '../utils/logger';
import type { AssistantLoader } from '../services/AssistantLoader';
import type { KnowledgeService } from '../services/KnowledgeService';
import { registerAssistantTools } from '../shared/mcp';
import { toStoredAuthoredEntry } from './assistantKnowledge';

/**
 * Boot initialization for the assistant catalog, extracted from index.ts so
 * the seed/reconcile branch is testable through injected collaborators
 * (loader, knowledge service, catalog) instead of module singleton wiring
 * (OD-51 test seam).
 */

/**
 * Publishes each assistant's authored knowledge from its file into the shared
 * knowledge store. Runs on every boot so that editing a knowledge file takes
 * effect on restart, and is idempotent so it is safe to repeat.
 */
export async function syncAuthoredKnowledge(
  knowledgeService: KnowledgeService,
  catalog: AssistantDefinition[],
): Promise<void> {
  let published = 0;
  for (const assistant of catalog) {
    for (const entry of assistant.knowledge ?? []) {
      await knowledgeService.publish(toStoredAuthoredEntry(assistant.id, entry), assistant.tenantId);
      published++;
    }
  }
  logger.info({ published }, 'Authored assistant knowledge synced to knowledge store');
}

/**
 * Hydrates the loader from persistence, then seeds on first boot or reconciles
 * against the on-disk catalog on subsequent boots.
 *
 * Hydration must run before reading `loader.list()`: without it the in-memory
 * map starts empty on every boot, the seed branch always runs, and the seed's
 * full re-registration clobbers operator edits (names, metadata, ownerId, tool
 * bindings, surfaces) on every restart (OD-51).
 */
export async function initializeAssistants(
  assistantLoader: AssistantLoader,
  knowledgeService: KnowledgeService,
  catalog: AssistantDefinition[],
): Promise<void> {
  await assistantLoader.loadFromPersistence();
  const existing = assistantLoader.list();

  if (existing.length === 0) {
    await seedCatalog(assistantLoader, catalog);
  } else {
    await registerAndReconcile(assistantLoader, existing, catalog);
  }

  // Sync the knowledge for the assistants this instance is actually running.
  await syncAuthoredKnowledge(knowledgeService, catalog);
}

/** First boot: seeds every assistant from the on-disk catalog and registers its tools. */
export async function seedCatalog(
  assistantLoader: AssistantLoader,
  catalog: AssistantDefinition[],
): Promise<void> {
  if (catalog.length > 0) {
    logger.info(
      { count: catalog.length, source: 'assistants/<id>/assistant.json' },
      'Seeding assistant catalog from discovered assistant folders',
    );
  } else {
    logger.warn('No assistant folders were discovered; initialization is robust to an empty catalog');
  }

  for (const assistant of catalog) {
    const saved = await assistantLoader.register(assistant);
    if (saved.tools && saved.tools.length > 0) {
      registerAssistantTools(saved.tools);
    }
  }

  logger.info({ count: assistantLoader.list().length }, 'Assistant catalog seeded');
}

/**
 * Subsequent boots: register tools from persisted assistants and reconcile the
 * on-disk catalog with them (adding new folders, repairing assistants that were
 * persisted without canonical tool bindings or with stale/declarative surfaces,
 * without overwriting admin edits).
 */
export async function registerAndReconcile(
  assistantLoader: AssistantLoader,
  existing: AssistantDefinition[],
  catalog: AssistantDefinition[],
): Promise<void> {
  logger.info({ count: existing.length }, 'Assistants already persisted, registering tools and reconciling catalog');

  // Register tools from persisted assistants (what's already stored)
  for (const assistant of existing) {
    if (assistant.tools && assistant.tools.length > 0) {
      registerAssistantTools(assistant.tools);
    }
  }

  for (const assistantDef of catalog) {
    const stored = assistantLoader.get(assistantDef.id);
    if (!stored) {
      // New assistant folder appeared since the last run; register it now.
      const saved = await assistantLoader.register(assistantDef);
      if (saved.tools && saved.tools.length > 0) {
        registerAssistantTools(saved.tools);
      }
      continue;
    }

    // Restore missing tool bindings when the persisted assistant has none.
    if ((!stored.tools || stored.tools.length === 0) && assistantDef.tools && assistantDef.tools.length > 0) {
      const updates: Partial<AssistantDefinition> = {
        tools: assistantDef.tools,
        // Keep other stored metadata unless absent; only inject canonical tools.
      };
      const updated = await assistantLoader.update(assistantDef.id, updates);
      if (updated && updated.tools && updated.tools.length > 0) {
        registerAssistantTools(updated.tools);
      }
      logger.info({ assistantId: assistantDef.id }, 'Repaired assistant tools from on-disk catalog');
    }

    // Heal declarative surfaces from the manifest (OD-51). Manifest wins on
    // difference: surfaces are deployment config, so stale stored shapes are
    // what gets repaired. A manifest without a surfaces block performs no
    // write — passing `surfaces: undefined` through update()'s shallow merge
    // would strip stored surfaces on the full-document replace. Deep-equal
    // comparison keeps the repair idempotent: the second boot writes nothing.
    if (
      assistantDef.surfaces &&
      JSON.stringify(assistantDef.surfaces) !== JSON.stringify(stored.surfaces ?? null)
    ) {
      await assistantLoader.update(assistantDef.id, { surfaces: assistantDef.surfaces });
      logger.info({ assistantId: assistantDef.id }, 'Repaired assistant surfaces from on-disk catalog');
    }
  }
}
