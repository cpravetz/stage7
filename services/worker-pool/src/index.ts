import express from 'express';
import workerPoolRoutes from './routes/worker-pool';
import assistantRoutes from './routes/assistants';
import knowledgeRoutes from './routes/knowledge';
import { assistantLoader, knowledgeService, persistence } from './utils/sharedInstance';
import { buildAssistantManifest, hasManifestSelection, getManifestValidationError } from './data/assistantManifest';
import { initializeAssistants as runAssistantBoot } from './data/assistantBoot';
import { errorHandler, requestId } from '@stage7/shared';
import { logger } from './utils/logger';

const app: express.Application = express();
app.use(requestId());
app.use(express.json({ limit: '50mb' }));

/**
 * Resolves and validates the on-disk assistant catalog (narrowed by STAGE7_ASSISTANTS),
 * then runs the boot sequence (hydrate → seed or reconcile → sync knowledge)
 * from ./data/assistantBoot, which takes its collaborators explicitly so the
 * seed/reconcile contract stays testable (OD-51 test seam).
 */
async function initializeAssistants(): Promise<void> {
  await ensurePersistenceReady();
  const catalog = resolveManifestCatalog();
  await runAssistantBoot(assistantLoader, knowledgeService, catalog);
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
