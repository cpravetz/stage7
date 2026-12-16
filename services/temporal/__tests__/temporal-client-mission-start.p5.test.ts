import { isMissionAwaitingInputError, missionStatus, MissionClient } from '../src/client/MissionClient'
import * as missionActivity from '../src/activities/missionActivity'

describe('MissionClient mission start (part 5)', () => {
  it.each([
    {
      outputs: { status: 'awaiting_review', gaps: [
        'The email was not sent.',
        'Task "Send" did not complete. Steps that ran: send_email.',
      ] },
      expected: { reviewStatus: 'awaiting_review', gaps: ['The email was not sent.', 'Task "Send" did not complete.'] },
    },
    {
      outputs: { status: 'awaiting_permission', pendingInteraction: {
        kind: 'mcp_permission', taskTitle: 'Send report', permission: { toolName: 'Email' },
      } },
      expected: { reviewStatus: 'awaiting_permission', taskTitle: 'Send report', toolName: 'Email' },
    },
    {
      outputs: { status: 'awaiting_review', gaps: ['The action receipt is uncertain.'] },
      expected: { reviewStatus: 'awaiting_review', gaps: ['The recorded result is uncertain.'], outcomeUncertain: true },
    },
  ])('persists review details instead of completion for $outputs.status', async ({ outputs, expected }) => {
    process.env.ARTIFACTS_URL = 'http://artifacts'
    delete process.env.GATEWAY_URL
    const writes: Array<Record<string, unknown>> = []
    const events: Array<Record<string, unknown>> = []
    let finish!: () => void
    const finished = new Promise<void>((resolve) => { finish = resolve })
    jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const requestUrl = String(url)
      const method = init?.method || 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      if (requestUrl.endsWith('/recovery-lease')) {
        return { ok: true, status: 200, json: async () => ({ claimed: true, released: true }) } as Response
      }
      if (requestUrl.endsWith('/events') && method === 'POST') {
        events.push(body)
        if (body.type === 'mission_needs_review') finish()
      }
      if (requestUrl.endsWith('/api/artifacts/missions') && method === 'POST') writes.push(body)
      if (method === 'GET') return {
        ok: true, status: 200, json: async () => ({ missionId: 'review-test', status: 'running', controlState: 'running' }),
      } as Response
      return { ok: true, status: 200, json: async () => ({}) } as Response
    })
    const runner = jest.fn(async () => ({ outputs }))
    const client = new MissionClient('default', runner)
    await client.startMission({ missionId: 'review-test', tenantId: 'tenant-1', assistantId: '', prompt: 'Send it.' })
    await finished
    expect(writes).toContainEqual(expect.objectContaining({ status: 'awaiting_review' }))
    expect(events).toContainEqual(expect.objectContaining({
      type: 'mission_needs_review',
      data: expect.objectContaining(expected),
    }))
    expect(events.some((event) => event.type === 'mission_completed')).toBe(false)
  })
  const originalTemporalAddress = process.env.TEMPORAL_ADDRESS
  const originalTemporalBackend = process.env.TEMPORAL_BACKEND
  const originalArtifactsUrl = process.env.ARTIFACTS_URL
  const originalGatewayUrl = process.env.GATEWAY_URL
  const originalToolExecutorUrl = process.env.TOOL_EXECUTOR_URL
  afterEach(() => {
    jest.restoreAllMocks()
    if (originalTemporalAddress === undefined) delete process.env.TEMPORAL_ADDRESS
    else process.env.TEMPORAL_ADDRESS = originalTemporalAddress
    if (originalTemporalBackend === undefined) delete process.env.TEMPORAL_BACKEND
    else process.env.TEMPORAL_BACKEND = originalTemporalBackend
    if (originalArtifactsUrl === undefined) delete process.env.ARTIFACTS_URL
    else process.env.ARTIFACTS_URL = originalArtifactsUrl
    if (originalGatewayUrl === undefined) delete process.env.GATEWAY_URL
    else process.env.GATEWAY_URL = originalGatewayUrl
    if (originalToolExecutorUrl === undefined) delete process.env.TOOL_EXECUTOR_URL
    else process.env.TOOL_EXECUTOR_URL = originalToolExecutorUrl
  })
  it.each([
    ['successful', { updated: true }, undefined, 'success', false],
    ['failed', { output: '{"success":false,"error":"provider rejected request"}' }, undefined, 'failure', true],
    ['unknown', { updated: true }, false, 'failure', true],
    ['missing record', { error: 'The original execution record is unavailable; the action outcome is unknown.' }, false, 'failure', true],
  ])('resumes with %s tool outcome after credentials are provided', async (_label, output, outcomeKnown, outcome, isError) => {
    delete process.env.TEMPORAL_ADDRESS
    process.env.ARTIFACTS_URL = 'http://artifacts'
    process.env.TOOL_EXECUTOR_URL = 'http://tool-executor:3500'
    delete process.env.GATEWAY_URL
    const client = new MissionClient()
    const input = {
      missionId: 'mission-tool-credentials',
      tenantId: 'tenant-1',
      assistantId: 'assistant-1',
      prompt: 'Complete the protected operation',
    }
    const plan = {
      summary: 'Complete protected operation',
      estimatedDuration: 'short',
      estimatedCost: 'low',
      requiresClarification: false,
      clarificationQuestions: [],
      clarificationAnswers: [],
      phases: [],
    }
    const actionKey = 'a'.repeat(64)
    const pendingInteraction = {
      kind: 'user_input' as const,
      phaseId: 'phase-1',
      taskId: 'task-1',
      taskTitle: 'Protected operation',
      agentRole: 'worker',
      question: 'Provide the SMTP host and username.',
      credentialRequest: {
        executionId: _label === 'missing record' ? `mission:agent:${actionKey}` : 'exec-pending-credential',
        toolId: 'protected-api',
        toolName: 'Protected API',
        missingCredentials: [
          { key: 'smtp_host', label: 'SMTP host' },
          { key: 'smtp_user', label: 'SMTP username' },
        ],
      },
      actionReceipts: [{
        toolId: 'protected-api',
        isError: true,
        content: '__ASK_USER__:credential request',
        outcome: 'question_asked' as const,
        ...(_label === 'missing record' ? {} : { actionKey }),
      }],
      resumeCount: 0,
    }
    jest.spyOn(client, 'startMission').mockResolvedValue(`mission-${input.missionId}`)
    const calls: Array<{ url: string; method?: string; body?: string }> = []
    jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const requestUrl = String(url)
      calls.push({
        url: requestUrl,
        method: init?.method,
        body: init?.body ? String(init.body) : undefined,
      })

      if (requestUrl.endsWith(`/api/artifacts/missions/${input.missionId}`) && (init?.method ?? "GET") === "GET") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            missionId: input.missionId,
            status: 'running',
            controlState: 'running',
            input,
            output: { outputs: { status: 'awaiting_user_input', pendingInteraction } },
          }),
        } as Response
      }
      if (requestUrl.endsWith(`/api/artifacts/missions/${input.missionId}/plan`)) {
        return { ok: true, status: 200, json: async () => plan } as Response
      }
      if (requestUrl.endsWith(`/api/artifacts/missions/${input.missionId}/recovery-lease`)) {
        return { ok: true, status: 200, json: async () => ({ claimed: true }) } as Response
      }
      if (requestUrl.includes('/api/vault/secrets/name/')) {
        const secretName = decodeURIComponent(new URL(requestUrl).pathname.split('/').at(-1) || '');
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: secretName.endsWith('smtp_host') ? 'secret-host' : 'secret-user' }),
        } as Response
      }
      if (requestUrl.includes('/api/tool-executor/executions/') && requestUrl.endsWith('/credentials')) {
        if (_label === 'missing record') {
          return {
            ok: false, status: 409,
            text: async () => JSON.stringify({ details: { code: 'EXECUTION_RECORD_UNAVAILABLE' } }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            status: 'completed',
            toolId: 'protected-api',
            output,
            ...(outcomeKnown === undefined ? {} : { outcomeKnown }),
          }),
        } as Response
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response
    })

    await expect(client.resumeMission(`mission-${input.missionId}`, {
      useConfiguredCredentials: true,
    })).resolves.toBe('resuming')

    const credentialCall = calls.find((call) => call.url.endsWith('/credentials'))
    expect(JSON.parse(credentialCall?.body || '{}')).toEqual({
      credentials: {
        smtp_host: 'vault://secret-host',
        smtp_user: 'vault://secret-user',
      },
    })
    const resumed = (client.startMission as jest.Mock).mock.calls[0] as [
      Record<string, unknown>,
      { pendingInteraction?: { actionReceipts?: Array<Record<string, unknown>> } },
    ]
    expect(resumed[0].interactionResponse).not.toContain('vault://')
    if (_label === 'missing record') {
      expect(resumed[0].interactionResponse).toContain('outcome of "Protected API" is unknown')
      expect(resumed[0].interactionResponse).toContain('Do not repeat')
    }
    expect(resumed[1].pendingInteraction?.actionReceipts).toEqual([
      expect.objectContaining({
        toolId: 'protected-api',
        isError,
        outcome,
        actionKey,
        content: JSON.stringify(output),
        ...(outcomeKnown === false ? { outcomeKnown: false } : {}),
      }),
    ])
  })
  it.each([
    ['missing values', `mission:agent:${'a'.repeat(64)}`, false, 409, 'EXECUTION_RECORD_UNAVAILABLE', 422],
    ['missing action key', 'legacy-execution', true, 409, 'EXECUTION_RECORD_UNAVAILABLE', 409],
    ['in-progress execution', `mission:agent:${'a'.repeat(64)}`, true, 409, 'IN_PROGRESS', 409],
    ['executor failure', `mission:agent:${'a'.repeat(64)}`, true, 500, undefined, 502],
  ])('does not resume for %s', async (_label, executionId, vaultFound, status, code, expectedStatus) => {
    process.env.ARTIFACTS_URL = 'http://artifacts'
    process.env.TOOL_EXECUTOR_URL = 'http://tool-executor:3500'
    const client = new MissionClient()
    const input = { missionId: 'blocked-resume', tenantId: 'tenant-1', assistantId: 'assistant-1', prompt: 'Complete the action' }
    const pendingInteraction = {
      kind: 'user_input', question: 'Provide the key', phaseId: 'phase-1', taskId: 'task-1',
      credentialRequest: { executionId, toolId: 'tool', toolName: 'Tool', missingCredentials: [{ key: 'key', label: 'Key' }] },
      actionReceipts: [],
    }
    jest.spyOn(client, 'startMission').mockResolvedValue('mission-blocked-resume')
    jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const requestUrl = String(url)
      if (requestUrl.endsWith('/api/artifacts/missions/blocked-resume') && (init?.method ?? 'GET') === 'GET') {
        return { ok: true, json: async () => ({ status: 'awaiting_review', input, output: { outputs: { pendingInteraction } } }) } as Response
      }
      if (requestUrl.includes('/api/vault/secrets/name/')) {
        return { ok: vaultFound, status: vaultFound ? 200 : 404, json: async () => ({ id: 'secret-key' }) } as Response
      }
      if (requestUrl.endsWith('/credentials')) {
        return { ok: false, status, text: async () => JSON.stringify({ error: 'Unavailable', details: { code } }) } as Response
      }
      throw new Error(`Unexpected request: ${requestUrl}`)
    })

    await expect(client.resumeMission('mission-blocked-resume', { useConfiguredCredentials: true }))
      .rejects.toMatchObject({ statusCode: expectedStatus })
    expect(client.startMission).not.toHaveBeenCalled()
  })
  it.each([
    ['vault reference', [{ key: 'token', label: 'Token' }], 'Use vault://prod-token for the token.', { token: 'vault://prod-token' }],
    ['JSON fragment', [{ key: 'smtp_host', label: 'SMTP host' }, { key: 'smtp_user', label: 'SMTP username' }], '{"smtp_host":"mail.example.com","smtp_user":"admin"}', { smtp_host: 'mail.example.com', smtp_user: 'admin' }],
    ['key:value pairs', [{ key: 'smtp_host', label: 'SMTP host' }, { key: 'smtp_user', label: 'SMTP username' }], 'smtp_host: mail.example.com, smtp_user: admin', { smtp_host: 'mail.example.com', smtp_user: 'admin' }],
  ])('accepts %s in a conversational reply for credential values', async (_format, missingCredentials, reply, expectedCredentials) => {
    delete process.env.TEMPORAL_ADDRESS
    process.env.ARTIFACTS_URL = 'http://artifacts'
    process.env.TOOL_EXECUTOR_URL = 'http://tool-executor:3500'
    delete process.env.GATEWAY_URL
    delete process.env.VAULT_URL
    const client = new MissionClient()
    const input = {
      missionId: 'mission-cred-format',
      tenantId: 'tenant-1',
      assistantId: 'assistant-1',
      prompt: 'Complete the protected operation',
    }
    const plan = {
      summary: '', estimatedDuration: '', estimatedCost: '', requiresClarification: false,
      clarificationQuestions: [], clarificationAnswers: [], phases: [],
    }
    const actionKey = 'b'.repeat(64)
    const pendingInteraction = {
      kind: 'user_input' as const,
      phaseId: 'phase-1',
      taskId: 'task-1',
      taskTitle: 'Protected operation',
      agentRole: 'worker',
      question: 'Provide the credentials.',
      credentialRequest: {
        executionId: 'exec-format-credential',
        toolId: 'protected-api',
        toolName: 'Protected API',
        missingCredentials,
      },
      actionReceipts: [{
        toolId: 'protected-api',
        isError: true,
        content: '__ASK_USER__:credential request',
        outcome: 'question_asked' as const,
        actionKey,
      }],
      resumeCount: 0,
    }
    jest.spyOn(client, 'startMission').mockResolvedValue(`mission-${input.missionId}`)
    const calls: Array<{ url: string; body?: string }> = []
    jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const requestUrl = String(url)
      calls.push({ url: requestUrl, body: init?.body ? String(init.body) : undefined })
      if (requestUrl.endsWith(`/api/artifacts/missions/${input.missionId}`) && (init?.method ?? "GET") === "GET") {
        return {
          ok: true, status: 200,
          json: async () => ({ missionId: input.missionId, status: 'running', controlState: 'running', input,
            output: { outputs: { status: 'awaiting_user_input', pendingInteraction } } }),
        } as Response
      }
      if (requestUrl.endsWith(`/api/artifacts/missions/${input.missionId}/plan`)) {
        return { ok: true, status: 200, json: async () => plan } as Response
      }
      if (requestUrl.endsWith(`/api/artifacts/missions/${input.missionId}/recovery-lease`)) {
        return { ok: true, status: 200, json: async () => ({ claimed: true }) } as Response
      }
      if (requestUrl.includes('/api/vault/secrets/name/')) {
        return { ok: false, status: 404, json: async () => ({}) } as Response
      }
      if (requestUrl.endsWith('/api/tool-executor/executions/exec-format-credential/credentials')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'completed', toolId: 'protected-api' }) } as Response
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response
    })

    await expect(client.resumeMission(`mission-${input.missionId}`, { interactionResponse: reply })).resolves.toBe('resuming')

    const credentialCall = calls.find((call) => call.url.endsWith('/credentials'))
    expect(JSON.parse(credentialCall?.body || '{}')).toEqual({ credentials: expectedCredentials })
    expect(client.startMission).toHaveBeenCalledTimes(1)
    expect(calls.filter((call) => call.url.endsWith('/credentials'))).toHaveLength(1)
  })
  it('resumes a pending mission with a single mission_resumed emission and no client-side user_input_resolved duplicate', async () => {
    delete process.env.TEMPORAL_ADDRESS
    process.env.ARTIFACTS_URL = 'http://artifacts'
    process.env.TOOL_EXECUTOR_URL = 'http://tool-executor:3500'
    delete process.env.GATEWAY_URL
    const client = new MissionClient()
    const input = {
      missionId: 'mission-resume-once',
      tenantId: 'tenant-1',
      assistantId: 'assistant-1',
      prompt: 'Complete the protected operation',
    }
    const pendingInteraction = {
      kind: 'user_input' as const,
      phaseId: 'phase-1',
      taskId: 'task-1',
      taskTitle: 'Protected operation',
      agentRole: 'worker',
      question: 'Provide the SMTP host.',
      credentialRequest: {
        executionId: 'exec-pending-credential',
        toolId: 'protected-api',
        toolName: 'Protected API',
        missingCredentials: [{ key: 'smtp_host', label: 'SMTP host' }],
      },
      actionReceipts: [],
      resumeCount: 0,
    }
    jest.spyOn(client, 'startMission').mockResolvedValue(`mission-${input.missionId}`)
    const events: Array<Record<string, unknown>> = []
    jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const requestUrl = String(url)
      if (requestUrl.endsWith(`/api/artifacts/missions/${input.missionId}`) && (init?.method ?? "GET") === "GET") {
        return {
          ok: true, status: 200,
          json: async () => ({ missionId: input.missionId, status: 'running', controlState: 'running', input,
            output: { outputs: { status: 'awaiting_user_input', pendingInteraction } } }),
        } as Response
      }
      if (requestUrl.endsWith(`/api/artifacts/missions/${input.missionId}/plan`)) {
        return { ok: true, status: 200, json: async () => ({ summary: '', estimatedDuration: '', estimatedCost: '', requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [], phases: [] }) } as Response
      }
      if (requestUrl.endsWith(`/api/artifacts/missions/${input.missionId}/recovery-lease`)) {
        return { ok: true, status: 200, json: async () => ({ claimed: true }) } as Response
      }
      if (requestUrl.endsWith('/events') && init?.method === 'POST') {
        events.push(JSON.parse(String(init.body)))
        return { ok: true, status: 200, json: async () => ({}) } as Response
      }
      if (requestUrl.endsWith('/api/tool-executor/executions/exec-pending-credential/credentials')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'completed', toolId: 'protected-api', output: { host: 'smtp.example.com' } }) } as Response
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response
    })

    await expect(client.resumeMission(`mission-${input.missionId}`, {
      interactionResponse: 'smtp_host: smtp.example.com',
    })).resolves.toBe('resuming')

    expect(client.startMission).toHaveBeenCalledTimes(1)
    expect(events.filter((event) => event.type === 'mission_resumed')).toHaveLength(1)
    // The client does not re-emit user_input_resolved; the orchestrator emits it
    // exactly once when the pending task resumes.
    expect(events.filter((event) => event.type === 'user_input_resolved')).toHaveLength(0)
  })
  it('reports specifically which configured credentials remain unresolved', async () => {
    delete process.env.TEMPORAL_ADDRESS
    process.env.ARTIFACTS_URL = 'http://artifacts'
    process.env.TOOL_EXECUTOR_URL = 'http://tool-executor:3500'
    delete process.env.GATEWAY_URL
    delete process.env.VAULT_URL
    const client = new MissionClient()
    const input = {
      missionId: 'mission-unresolved-credentials',
      tenantId: 'tenant-1',
      assistantId: 'assistant-1',
      prompt: 'Complete the protected operation',
    }
    const plan = {
      summary: '', estimatedDuration: '', estimatedCost: '', requiresClarification: false,
      clarificationQuestions: [], clarificationAnswers: [], phases: [],
    }
    const pendingInteraction = {
      kind: 'user_input' as const,
      phaseId: 'phase-1',
      taskId: 'task-1',
      taskTitle: 'Protected operation',
      agentRole: 'worker',
      question: 'Provide the SMTP host and username.',
      credentialRequest: {
        executionId: 'exec-unresolved-credential',
        toolId: 'protected-api',
        toolName: 'Protected API',
        missingCredentials: [
          { key: 'smtp_host', label: 'SMTP host' },
          { key: 'smtp_user', label: 'SMTP username' },
        ],
      },
      actionReceipts: [],
      resumeCount: 0,
    }
    jest.spyOn(client, 'startMission').mockResolvedValue(`mission-${input.missionId}`)
    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const requestUrl = String(url)
      if (requestUrl.endsWith(`/api/artifacts/missions/${input.missionId}`)) {
        return {
          ok: true, status: 200,
          json: async () => ({ missionId: input.missionId, status: 'running', controlState: 'running', input,
            output: { outputs: { status: 'awaiting_user_input', pendingInteraction } } }),
        } as Response
      }
      if (requestUrl.endsWith(`/api/artifacts/missions/${input.missionId}/plan`)) {
        return { ok: true, status: 200, json: async () => plan } as Response
      }
      if (requestUrl.endsWith(`/api/artifacts/missions/${input.missionId}/recovery-lease`)) {
        return { ok: true, status: 200, json: async () => ({ claimed: true }) } as Response
      }
      if (requestUrl.includes('/api/vault/secrets/name/')) {
        return { ok: false, status: 404, json: async () => ({}) } as Response
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response
    })

    let error: unknown
    try {
      await client.resumeMission(`mission-${input.missionId}`, {
        interactionResponse: 'The credentials are already configured and ready to use.',
      })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('smtp_host (SMTP host)')
    expect((error as Error).message).toContain('smtp_user (SMTP username)')
    expect((error as Error).message).toContain('Provide the values or point to existing secrets')
    expect(client.startMission).not.toHaveBeenCalled()
  })
});
