import { MissionClient } from '../src/client/MissionClient'

/**
 * Regression coverage for the Mission Room auth incident (OD-18, fix 2ca8309).
 *
 * The mission routes copy the caller's `authorization` and `x-stage7-tenant-id`
 * headers into resumeMission's continuation (services/temporal/src/routes/missions.ts),
 * and the client must forward both headers on every Vault credential lookup it
 * makes (GET /api/vault/secrets/name/:name). Before the fix the client performed
 * those lookups headerless and fell back to `?tenantId=system`, so tenant-scoped
 * secrets resolved against the wrong tenant and Vault failed the request closed.
 *
 * The HTTP layer is mocked at `global.fetch` — the shared httpRequest helper
 * passes `options.headers` through verbatim as `init.headers`, so the captured
 * headers are exactly what the client put on the wire.
 */

const FORWARDED_HEADERS = {
  authorization: 'Bearer mission-user-jwt',
  'x-stage7-tenant-id': 'tenant-42',
}

const PLAN = {
  summary: '',
  estimatedDuration: '',
  estimatedCost: '',
  requiresClarification: false,
  clarificationQuestions: [],
  clarificationAnswers: [],
  phases: [],
}

interface VaultLookup {
  url: string
  headers: Record<string, unknown>
}

function credentialPendingInteraction(missionId: string, executionId: string, missingCredentials: Array<{ key: string; label: string }>) {
  return {
    kind: 'user_input' as const,
    phaseId: 'phase-1',
    taskId: 'task-1',
    taskTitle: 'Send SMS',
    agentRole: 'worker',
    resumeCount: 0,
    question: 'Provide accountSid, authToken.',
    credentialRequest: {
      executionId,
      toolId: 'send-sms-via-twilio',
      toolName: 'Send SMS via Twilio',
      missingCredentials,
    },
    actionReceipts: [],
  }
}

function setupMissionFixture(workflowId: string, executionId: string, missingCredentials: Array<{ key: string; label: string }>) {
  // resumeMission strips the mission- prefix: persistence keys records by the bare id.
  const missionId = workflowId.startsWith('mission-') ? workflowId.slice('mission-'.length) : workflowId
  const input = {
    missionId,
    tenantId: 'tenant-1',
    assistantId: 'assistant-1',
    prompt: 'Send an SMS through Twilio',
  }
  const client = new MissionClient()
  jest.spyOn(client, 'startMission').mockResolvedValue(workflowId)
  const vaultLookups: VaultLookup[] = []
  jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const requestUrl = String(url)
    const method = init?.method
    if (requestUrl.includes('/api/vault/secrets/name/')) {
      vaultLookups.push({ url: requestUrl, headers: (init?.headers || {}) as Record<string, unknown> })
      return { ok: true, status: 200, json: async () => ({ id: `vault-${vaultLookups.length}` }) } as Response
    }
    if (requestUrl.endsWith(`/api/artifacts/missions/${missionId}`) && (method === undefined || method === 'GET')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          missionId,
          status: 'running',
          controlState: 'running',
          input,
          output: {
            outputs: {
              status: 'awaiting_user_input',
              pendingInteraction: credentialPendingInteraction(missionId, executionId, missingCredentials),
            },
          },
        }),
      } as Response
    }
    if (requestUrl.endsWith('/plan')) {
      return { ok: true, status: 200, json: async () => PLAN } as Response
    }
    if (requestUrl.endsWith('/recovery-lease')) {
      return { ok: true, status: 200, json: async () => ({ claimed: true }) } as Response
    }
    if (requestUrl.endsWith(`/api/tool-executor/executions/${executionId}/credentials`)) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: 'completed', toolId: 'send-sms-via-twilio', output: { sent: true } }),
      } as Response
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response
  })
  return { client, vaultLookups }
}

const originalArtifactsUrl = process.env.ARTIFACTS_URL
const originalGatewayUrl = process.env.GATEWAY_URL
const originalToolExecutorUrl = process.env.TOOL_EXECUTOR_URL
const originalVaultUrl = process.env.VAULT_URL

afterEach(() => {
  jest.restoreAllMocks()
  if (originalArtifactsUrl === undefined) delete process.env.ARTIFACTS_URL
  else process.env.ARTIFACTS_URL = originalArtifactsUrl
  if (originalGatewayUrl === undefined) delete process.env.GATEWAY_URL
  else process.env.GATEWAY_URL = originalGatewayUrl
  if (originalToolExecutorUrl === undefined) delete process.env.TOOL_EXECUTOR_URL
  else process.env.TOOL_EXECUTOR_URL = originalToolExecutorUrl
  if (originalVaultUrl === undefined) delete process.env.VAULT_URL
  else process.env.VAULT_URL = originalVaultUrl
})

describe('MissionClient forwards caller identity headers to Vault credential lookups', () => {
  beforeEach(() => {
    process.env.ARTIFACTS_URL = 'http://artifacts'
    process.env.TOOL_EXECUTOR_URL = 'http://tool-executor:3500'
    delete process.env.GATEWAY_URL
    delete process.env.VAULT_URL
  })

  it('resolving use-configured credentials forwards authorization and tenant headers on every Vault secret lookup', async () => {
    const { client, vaultLookups } = setupMissionFixture('mission-header-use-configured', 'exec-use-configured', [
      { key: 'accountSid', label: 'accountSid' },
      { key: 'authToken', label: 'authToken' },
    ])

    await expect(client.resumeMission('mission-header-use-configured', {
      useConfiguredCredentials: true,
      headers: FORWARDED_HEADERS,
    })))).resolves.toBe('resuming')

    expect(vaultLookups.length).toBeGreaterThan(0)
    for (const lookup of vaultLookups) {
      expect(lookup.headers).toEqual(FORWARDED_HEADERS)
    }
  })

  it('resolving a secret: reference from the user reply forwards the headers on the Vault lookup', async () => {
    const { client, vaultLookups } = setupMissionFixture('mission-header-secret-ref', 'exec-secret-ref', [
      { key: 'authToken', label: 'authToken' },
    ])

    await expect(client.resumeMission('mission-header-secret-ref', {
      interactionResponse: 'authToken: secret:twilio-auth',
      headers: FORWARDED_HEADERS,
    })))).resolves.toBe('resuming')

    expect(vaultLookups.length).toBeGreaterThan(0)
    for (const lookup of vaultLookups) {
      expect(lookup.headers).toEqual(FORWARDED_HEADERS)
    }
  })

  it('the per-key configured-credential fallback forwards the headers on the Vault lookups', async () => {
    const { client, vaultLookups } = setupMissionFixture('mission-header-already-configured', 'exec-already-configured', [
      { key: 'accountSid', label: 'accountSid' },
      { key: 'authToken', label: 'authToken' },
    ])

    await expect(client.resumeMission('mission-header-already-configured', {
      interactionResponse: 'The credentials are already configured and ready to use.',
      headers: FORWARDED_HEADERS,
    })))).resolves.toBe('resuming')

    expect(vaultLookups.length).toBeGreaterThan(0)
    for (const lookup of vaultLookups) {
      expect(lookup.headers).toEqual(FORWARDED_HEADERS)
    }
  })

  it('does not fabricate identity headers when the continuation carries none', async () => {
    const { client, vaultLookups } = setupMissionFixture('mission-header-none', 'exec-no-headers', [
      { key: 'accountSid', label: 'accountSid' },
      { key: 'authToken', label: 'authToken' },
    ])

    await expect(client.resumeMission('mission-header-none', {
      useConfiguredCredentials: true,
    })))).resolves.toBe('resuming')

    expect(vaultLookups.length).toBeGreaterThan(0)
    for (const lookup of vaultLookups) {
      expect(lookup.headers.authorization).toBeUndefined()
      expect(lookup.headers['x-stage7-tenant-id']).toBeUndefined()
    }
  })
})
