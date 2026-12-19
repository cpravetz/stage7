import http from 'http';
import express from 'express';
import gatewayRoutes from './routes/gateway';
import auxRoutes from './routes/aux';
import surfaceRoutes from './routes/surfaces';
import proxyRoutes from './routes/proxy';
import messagingRoutes from './routes/messaging';
import workersRoutes from './routes/workers';
import { gatewayRegistry, gatewayProxy, setWsGateway } from './utils/sharedInstances';
import { ServiceDefinition } from './utils/serviceRegistry';
import { logger, errorHandler, requestId } from '@stage7/shared';
import { WebSocketGateway } from './services/WebSocketGateway';

const app: express.Application = express();
app.use(requestId());

const MISSING_SERVICES: ServiceDefinition[] = [
  { id: 'brain', name: 'Brain / LLM Layer', baseUrl: 'http://brain:3100', healthPath: '/api/brain/health' },
  { id: 'workers', name: 'Worker Pool', baseUrl: 'http://worker-pool:3200', healthPath: '/api/workers/health' },
  { id: 'agent-runtime', name: 'Agent Runtime', baseUrl: 'http://agent-runtime:3400', healthPath: '/api/agent-runtime/health' },
  { id: 'tool-executor', name: 'Tool Executor', baseUrl: 'http://tool-executor:3500', healthPath: '/api/tool-executor/health' },
  { id: 'temporal', name: 'Temporal Workflow Engine', baseUrl: 'http://temporal:4100', healthPath: '/api/temporal/health' },
  { id: 'vault', name: 'Vault', baseUrl: 'http://vault:4000', healthPath: '/api/vault/health' },
  { id: 'artifacts', name: 'Artifacts', baseUrl: 'http://artifacts:4200', healthPath: '/api/artifacts/health' },
  { id: 'auth', name: 'Auth', baseUrl: 'http://auth:4300', healthPath: '/api/auth/health' },
];

MISSING_SERVICES.forEach((svc) => {
  gatewayRegistry.register(svc);
  gatewayProxy.registerProxy(svc.id, svc.baseUrl);
  logger.info({ serviceId: svc.id, baseUrl: svc.baseUrl }, 'Registered Stage7 service');
});

app.use('/api/gateway', express.json({ limit: '50mb' }), gatewayRoutes);
// OD-39 D1: AUX reachability probe for the EntityWorkspace AUX tab's
// degradation state. Mounted before the generic proxy so the path is
// gateway-direct; the browser calls it via the frontend's /api proxy.
app.use('/api/gateway/aux', auxRoutes);
// OD-46 Part 3: generalized per-surface probe. Mounted before the generic
// proxy for the same reason as the legacy aux route above; the legacy route
// stays until the frontend's surface panel refactor (OD-46 Part 2) retires it.
app.use('/api/gateway/surfaces', surfaceRoutes);
app.use('/api/gateway', express.json({ limit: '50mb' }), messagingRoutes);
// Keep worker proxy request bodies intact. The workers router parses JSON only
// for its direct assistant-registration endpoint before proxying other calls.
app.use('/api/workers', workersRoutes);
app.use('/api', proxyRoutes);

// OD-19 D4: terminal JSON handler — nothing falls through to Express's
// bare-text finalhandler (e.g. malformed JSON on gateway-direct routes).
app.use(errorHandler());

const PORT = process.env.PORT || 3000;

const server = http.createServer(app);
const wsGateway = new WebSocketGateway(server, '/ws');
setWsGateway(wsGateway);

if (require.main === module) {
  server.listen(PORT, () => {
    wsGateway.start();
    logger.info({ port: PORT, services: gatewayRegistry.list().map((s) => s.id) }, 'Gateway service listening');
  });
}

export default app;
