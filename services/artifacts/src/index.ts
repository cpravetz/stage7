import express from 'express';
import path from 'path';
import documentRoutes from './routes/documents';
import missionRoutes from './routes/missions';
import brainPersistenceRoutes from './routes/brainPersistence';
import vectorRoutes from './routes/vectors';
import { artifactsService } from './services/ArtifactsService';
import { healthRouter, logger, errorHandler, requestId } from '@stage7/shared';

const app: express.Application = express();
app.use(requestId());
app.use(express.json({ limit: '50mb' }));

app.use('/api/artifacts', healthRouter({
  service: 'artifacts',
  check: {
    fields: async () => {
      await artifactsService.ready();
      return { durable: artifactsService.isDurable() };
    },
    status: () => (artifactsService.isPersistenceAvailable() ? 'ok' : 'degraded'),
  },
}));

app.use('/api/artifacts/documents', documentRoutes);
app.use('/api/artifacts/missions', missionRoutes);
app.use('/api/artifacts/brain', brainPersistenceRoutes);
app.use('/api/artifacts/vectors', vectorRoutes);

// Serve local artifact files if configured
const localDir = process.env.ARTIFACTS_LOCAL_DIR;
if (localDir) {
  const resolved = path.resolve(localDir);
  app.use('/files', express.static(resolved, { index: false }));
  logger.info({ localDir: resolved }, 'Serving local artifact files at /files');
}

// OD-19 D4: terminal JSON handler — nothing falls through to Express's
// bare-text finalhandler.
app.use(errorHandler());

const PORT = process.env.PORT || 4200;

if (require.main === module) {
  artifactsService.ready()
    .then(() => {
      const server = app.listen(PORT, () => {
        logger.info({ port: PORT }, 'Artifacts service listening');
      });
      server.on('error', (err) => {
        logger.fatal({ err, port: PORT }, 'Artifacts service failed to listen');
        process.exitCode = 1;
      });
    })
    .catch((err: unknown) => {
      logger.fatal({ err }, 'Artifacts service startup aborted because MongoDB is unavailable');
      process.exitCode = 1;
    });
}

export { ArtifactsService, artifactsService } from './services/ArtifactsService';
export { MongoStore } from './services/MongoStore';
export * from './types';
export default app;