import express from 'express';
import brainRoutes from './routes/brain';
import distillationRoutes from './routes/distillation';
import embeddingsRoutes from './routes/embeddings';
import { brainInstance as brain } from './utils/sharedInstance';
import { logger } from './utils/logger';
import { errorHandler, requestId } from '@stage7/shared';

export { brainInstance } from './utils/sharedInstance';
export { BrainService } from './services/BrainService';
export { BrainServiceFacade } from './services/modules/BrainServiceFacade';
export { DistillationService, createDistillationService } from './services/DistillationService';
export { DistillationOrchestrator, createDistillationOrchestrator } from './services/DistillationOrchestrator';
export * from './services/DistillationService';
export * from './services/DistillationOrchestrator';

const app: express.Application = express();
app.use(requestId());
app.use(express.json({ limit: '50mb' }));

setTimeout(() => {
  const providers = brain.listProviders();
  logger.info({ providers: providers.map((p) => p.id) }, 'Brain ready with providers');
}, 100);

app.use('/api/brain', brainRoutes);
app.use('/api/brain/distillation', distillationRoutes);
app.use('/api/brain/embeddings', embeddingsRoutes);

app.use(errorHandler());

const PORT = process.env.PORT || 3100;

if (require.main === module) {
  app.listen(PORT, () => {
    logger.info({ port: PORT }, 'Brain service listening');
  });
}

export default app;
