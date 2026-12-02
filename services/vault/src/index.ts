import express from 'express';
import vaultRoutes from './routes/vault';
import { secretStore } from './routes/vault';
import { SecretStore } from './services/SecretStore';
import { logger } from './utils/logger';
import { errorHandler, requestId } from '@stage7/shared';

const app: ReturnType<typeof express> = express();
app.use(requestId());
app.use(express.json({ limit: '50mb' }));

app.use('/api/vault', vaultRoutes);

// OD-19 D4: terminal JSON handler — nothing falls through to Express's
// bare-text finalhandler.
app.use(errorHandler());

const PORT = process.env.PORT || 4000;

if (require.main === module) {
  app.listen(PORT, () => {
    logger.info({ port: PORT }, 'Vault service listening');
  });
}

export { secretStore };
export { SecretStore };
export default app;
