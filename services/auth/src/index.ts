import express from 'express';
import authRoutes from './routes/auth';
import { logger } from './utils/logger';
import { errorHandler, requestId } from '@stage7/shared';

const app: ReturnType<typeof express> = express();
app.use(requestId());
app.use(express.json({ limit: '50mb' }));

app.use('/api/auth', authRoutes);

// OD-19 D4: terminal JSON handler — nothing falls through to Express's
// bare-text finalhandler.
app.use(errorHandler());

const PORT = process.env.PORT || 4300;

if (require.main === module) {
  app.listen(PORT, () => {
    logger.info({ port: PORT }, 'Auth service listening');
  });
}

export default app;
