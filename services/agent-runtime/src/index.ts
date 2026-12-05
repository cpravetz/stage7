import express from 'express'
import agentsRouter from './routes/agents'
import { runtime } from './utils/sharedInstance'
import { errorHandler, healthRouter, requestId } from '@stage7/shared'

const app: express.Application = express()

app.use(requestId())
app.use(express.json({ limit: '50mb' }))

app.use('/api/agent-runtime', healthRouter({
  service: 'agent-runtime',
  check: { fields: () => ({ agents: runtime.listAgents().length }) },
}));
app.use('/api/agent-runtime', agentsRouter)

// OD-19 D4: the shared terminal handler replaces the un-gated raw-message
// handler — typed errors pass through, everything else answers the safe envelope.
app.use(errorHandler())

const PORT = process.env.PORT || 3400

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Agent Runtime service listening on port ${PORT} with ${runtime.listAgents().length} agents`)
  })
}

export { app }
