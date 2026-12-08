import express from 'express';
import path from 'path';
import fs from 'fs';
import documentRoutes from './routes/documents';
import missionRoutes from './routes/missions';
import brainPersistenceRoutes from './routes/brainPersistence';
import vectorRoutes from './routes/vectors';
import { artifactsService } from './services/ArtifactsService';
import { localArtifactsDir } from './services/Storage';
import { healthRouter, logger, errorHandler, requestId, requestTenantId, requestUserId } from '@stage7/shared';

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

// Serve local artifact files if configured. Blobs are stored under
// `tenants/<tenant>/<owner>/…`, so the route only serves paths inside the
// caller's own tenant/owner prefix — a bare static mount would hand any file to
// anyone who knew the key (multi-tenancy).
const localDir = localArtifactsDir();
if (localDir) {
  const resolved = path.resolve(localDir);
  app.get('/files/*', (req: express.Request, res) => {
    const tenantId = requestTenantId(req);
    const owner = requestUserId(req);
    const scopeSegments = [tenantId, owner]
      .filter((segment): segment is string => typeof segment === 'string' && segment.length > 0)
      .map((segment) => segment.replace(/[^A-Za-z0-9._-]/g, '_'));
    const requested = ((req.params as Record<string, string>)[0]) ?? '';
    // A scoped caller may only read under its own tenant/owner prefix. An
    // unscoped service caller (no identity headers) keeps the legacy full read.
    if (scopeSegments.length > 0) {
      const prefix = `tenants/${scopeSegments.join('/')}/`;
      if (!requested.startsWith(prefix)) {
        res.status(404).json({ error: 'File not found' });
        return;
      }
    }
    const target = path.resolve(path.join(resolved, requested));
    if (target !== resolved && !target.startsWith(resolved + path.sep)) {
      res.status(404).json({ error: 'File not found' });
      return;
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      res.status(404).json({ error: 'File not found' });
      return;
    }
    res.sendFile(target);
  });
  logger.info({ localDir: resolved }, 'Serving scoped local artifact files at /files');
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