import express from 'express';
import workerPoolRoutes from './routes/worker-pool';
import assistantRoutes from './routes/assistants';
import knowledgeRoutes from './routes/knowledge';
import { assistantLoader, knowledgeService, persistence } from './utils/sharedInstance';
import { buildAssistantManifest, hasManifestSelection, getManifestValidationError } from './data/assistantManifest';
import { toStoredAuthoredEntry } from './data/assistantKnowledge';
import type { AssistantDefinition } from '@stage7/shared';
import { errorHandler, requestId } from '@stage7/shared';
import { logger } from './utils/logger';
import { registerAssistantTools } from './shared/mcp';
import { emitAssistantRegistered } from './services/AssistantLifecycleObserver';

const app: express.Application = express();
app.use(requestId());
app.use(express.json({ limit: '50mb' }));

/**
 * Publishes each assistant's authored knowledge from its file into the shared
 * knowledge store. Runs on every boot so that editing a knowledge file takes
 * effect on restart, and is idempotent so it is safe to repeat.
 */
async function syncAuthoredKnowledge(catalog: AssistantDefinition[]): Promise<void> {
  let published = 0;
  for (const assistant of catalog) {
    for (const entry of assistant.knowledge ?? []) {
      await knowledgeService.publish(toStoredAuthoredEntry(assistant.id, entry), assistant.tenantId);
      published++;
    }
  }
  logger.info({ published }, 'Authored assistant knowledge synced to knowledge store');
}

async function initializeAssistants(): Promise<void> {
  await ensurePersistenceReady();
  const existing = assistantLoader.list();
  const catalog = resolveManifestCatalog();

  if (existing.length === 0) {
    await seedCatalog(catalog);
  } else {
    await registerAndReconcile(existing, catalog);
  }

  // Sync the knowledge for the assistants this instance is actually running.
  await syncAuthoredKnowledge(catalog);
}

/** Waits for persistence to be ready, failing startup with a clear message. */
async function ensurePersistenceReady(): Promise<void> {
  try {
    await persistence.ready();
  } catch (err) {
    throw Object.assign(
      new Error(
        `MongoDB is required for assistant knowledge persistence. Refusing to start: ${
          err instanceof Error ? err.message : String(err)
        }`,
      ),
      { cause: err },
    );
  }
}

/** Resolves and validates the on-disk assistant catalog (narrowed by STAGE7_ASSISTANTS). */
function resolveManifestCatalog() {
  const manifest = buildAssistantManifest(process.env.STAGE7_ASSISTANTS);
  if (hasManifestSelection(manifest)) {
    const validationError = getManifestValidationError(manifest);
    if (validationError) {
      logger.error({ error: validationError }, 'STAGE7_ASSISTANTS validation failed');
      throw new Error(validationError);
    }
    logger.info({ selected: manifest.validIds.length }, 'STAGE7_ASSISTANTS manifest active, filtering catalog');
  }
  // Assistants come from folders on disk. manifest.catalog is that set already
  // narrowed by STAGE7_ASSISTANTS, so there is no second list of what exists:
  // the folders are the inventory, and an unselected folder is simply one the
  // operator did not ask for.
  return manifest.catalog;
}

/** First boot: seeds every assistant from the on-disk catalog and registers its tools. */
async function seedCatalog(catalog: AssistantDefinition[]): Promise<void> {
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
    emitAssistantRegistered(saved.id, saved.name);
  }

  logger.info({ count: assistantLoader.list().length }, 'Assistant catalog seeded');
}

/**
 * Subsequent boots: register tools from persisted assistants and reconcile the
 * on-disk catalog with them (adding new folders, repairing assistants that were
 * persisted without canonical tool bindings, without overwriting admin edits).
 */
async function registerAndReconcile(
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
      emitAssistantRegistered(saved.id, saved.name);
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
  }
}

app.use('/api/workers', workerPoolRoutes);
app.use('/api/workers', assistantRoutes);
app.use('/api/workers', knowledgeRoutes);

// OD-19 D4: terminal JSON handler — nothing falls through to Express's
// bare-text finalhandler.
app.use(errorHandler());

const PORT = process.env.PORT || 3200;

// Do not accept traffic until the catalog is seeded and knowledge is synced.
// Serving requests with an unsynced knowledge store would mean answering with
// a prompt that is missing knowledge the assistant is supposed to have.
initializeAssistants()
  .then(() => {
    logger.info({ assistants: assistantLoader.list().length }, 'Worker Pool ready');
    if (require.main === module) {
      app.listen(PORT, () => {
        logger.info({ port: PORT, assistants: assistantLoader.list().length }, 'WorkerPool service listening');
      });
    }
  })
  .catch((err) => {
    logger.error({ err }, 'Worker Pool failed to initialize; not starting');
    process.exit(1);
  });

export default app;
