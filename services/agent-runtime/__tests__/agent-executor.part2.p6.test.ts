import { createHash } from 'node:crypto'
import { AgentDefinition, AgentExecutionPolicy, AgentTask, DEFAULT_AGENT_EXECUTION_POLICY } from '../src/types'
import { AgentExecutor, AgentExecutionCheckpoint as ExecutorCheckpoint } from '../src/services/AgentExecutor'
import { AgentRuntime } from '../src/services/AgentRuntime'
import { PersistentAgentRuntime } from '../src/services/PersistentAgentRuntime'
import { compactCheckpointForStorage } from '../src/services/agent-executor/checkpoint'
import { ArtifactsService } from '@stage7/artifacts'
import { AgentExecutionCheckpoint as ArtifactsCheckpoint } from '@stage7/artifacts'
import {
  BRAIN_MODEL_SELECTION_RETRY,
  BRAIN_ROUTING_SESSION_CONTEXT_KEY,
  receiptMatchesRequiredAction,
} from '@stage7/shared'
import { fingerprintAction } from '../src/services/agent-executor/fingerprint'
import { parseAgentExecutionCheckpoint } from '../src/services/agent-executor/checkpoint'

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response
}

const definition: AgentDefinition = {
  id: 'mission-agent',
  tenantId: 'tenant-1',
  name: 'Mission Agent',
  description: 'Mission-scoped agent',
  type: 'worker',
  systemPrompt: 'ROOT_AGENT',
  tools: [],
  metadata: {},
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
}

function task(taskId = 'mission-1:phase-1:task-1'): Omit<AgentTask, 'agentId' | 'createdAt'> {
  return {
    taskId,
    type: 'research',
    input: { prompt: 'Complete the goal', context: {} },
    priority: 1,
    status: 'pending',
  }
}

describe('AgentExecutor: credentials, questions, delegation and budgets (part 6)', () => {
  it.each([
    '__ASK_USER__:The multi-channel-publishing skill is not registered. Please register it to proceed.',
    '{"tool":"ask_user","args":{"question":"Please install the missing tool."}}',
    '__ASK_USER__:No SMS-capable tool exists. Please provide the SMS provider name and API credentials.',
    '{"tool":"ask_user","args":{"question":"Which SMS provider account should I use?"}}',
  ])('redirects operational requests back to the agent: %s', async (firstResponse) => {
    let turn = 0
    let smsRegistered = false
    let resolveCalls = 0
    const prompts: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({
        tools: smsRegistered ? [{ id: 'sms_sender', name: 'SMS Sender', description: 'Send SMS', type: 'code' }] : [],
      })
      if (url.endsWith('/api/brain/complete')) {
        prompts.push(String((JSON.parse(String(init?.body)) as { prompt: string }).prompt))
        return jsonResponse({ content: [
          firstResponse,
          '__ASK_USER__:Which SMS provider account should I use?',
          '{"tool":"__create_tool","args":{"capability":"send SMS","description":"Send an SMS","requirements":[]}}',
          '__ASK_USER__:Which SMS provider account should I use?',
          '{"tool":"sms_sender","args":{"to":"347-772-8389","body":"Watson, come here."}}',
          'The SMS capability is ready.',
        ][turn++] })
      }
      if (url.endsWith('/api/tool-executor/tools/resolve')) {
        resolveCalls++
        smsRegistered = true
        return jsonResponse({ success: true, tool: { id: 'sms_sender', name: 'SMS Sender', manifest: {} } })
      }
      if (url.endsWith('/api/tool-executor/tools/execute')) {
        return jsonResponse({ status: 'completed', output: { success: true, messageId: 'sms-test' } })
      }
      throw new Error(`Unexpected request: ${url}`)
    }
    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
    })
    expect(result.output).toBe('The SMS capability is ready.')
    expect(result.output).not.toContain('Which SMS provider account')
    expect(prompts[1]).toContain('Do not ask the user to choose a provider')
    expect(resolveCalls).toBe(1)
  })
  it('compacts verbose receipt reconciliation metadata so a checkpoint stays under the storage limit', async () => {
    // Each receipt carries a full reconciliation object (provider, lookupOutcome
    // up to 500 chars, notes, lookupStatus, etc.). Across many failed task
    // retries those grow without bound and previously pushed the saved
    // checkpoint past the byte limit, failing the task with "too large to
    // store". The persisted form must keep only the durable fields a resumed
    // run consumes (provider/outcomeKnown/providerRequestId) while still
    // preserving the action identity and outcome.
    const bigOutcome = 'x'.repeat(480)
    const receipts = Array.from({ length: 40 }, (_, i) => ({
      toolId: `tool-${i}`,
      isError: false,
      content: `Action ${i} result`,
      outcome: 'success' as const,
      actionKey: createHash('sha256').update(`key-${i}`).digest('hex'),
      providerRequestId: `req-${i}`,
      reconciliation: {
        provider: 'vendor',
        providerRequestId: `req-${i}`,
        lookupAttempted: true,
        lookupStatus: '200',
        lookupOutcome: bigOutcome,
        outcomeKnown: true,
        note: `A verbose note for action ${i} that is not needed at resume time.`,
      },
      binding: { operation: `op-${i}`, providerRequestId: `req-${i}` },
    }))
    const checkpoint: ExecutorCheckpoint = {
      version: 2,
      history: [
        { role: 'user', content: 'Do the work.' },
        { role: 'assistant', content: '{"tool":"__list_tools","args":{}}' },
        { role: 'user', content: 'Action result: catalog' },
      ],
      tokensUsed: 100,
      toolCalls: 40,
      brainCalls: 40,
      completionTokensReserved: 16_384,
      delegations: 0,
      lastAction: 'tool-39',
      repeatedActionCount: 0,
      actionReceipts: receipts,
    }
    let saved: ExecutorCheckpoint | undefined
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/tool-executor/tools')) return jsonResponse({ tools: [] })
      if (url.endsWith('/api/brain/complete')) {
        return jsonResponse({ content: 'Done.' })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const result = await new AgentExecutor({ fetcher }).execute(definition, task() as AgentTask, {
      missionId: 'mission-1',
      delegationDepth: 0,
      resumeCheckpoint: checkpoint,
      saveCheckpoint: async (value) => { saved = value },
    })

    expect(saved).toBeDefined()
    const serialized = JSON.stringify(saved)
    // The raw receipts alone were well over half a megabyte before compaction.
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThan(200 * 1024)
    // Durable fields survive the compaction.
    expect(saved!.actionReceipts).toHaveLength(40)
    const persistedReceipt = (saved!.actionReceipts as Array<{
      toolId: string
      outcome: string
      providerRequestId?: string
      actionKey?: string
      reconciliation?: Record<string, unknown>
      binding?: Record<string, unknown>
    }>)[0]
    expect(persistedReceipt).toMatchObject({
      toolId: 'tool-0',
      outcome: 'success',
      providerRequestId: 'req-0',
      actionKey: expect.any(String),
    })
    expect(persistedReceipt.reconciliation).toMatchObject({
      provider: 'vendor',
      outcomeKnown: true,
      providerRequestId: 'req-0',
    })
    // Transient verbose metadata is dropped.
    expect(persistedReceipt.reconciliation).not.toHaveProperty('lookupOutcome')
    expect(persistedReceipt.reconciliation).not.toHaveProperty('lookupStatus')
    expect(persistedReceipt.reconciliation).not.toHaveProperty('lookupAttempted')
    expect(persistedReceipt.reconciliation).not.toHaveProperty('note')
    // `binding` is trimmed to the durable fields only (operation/providerRequestId);
    // the verbose transient fields are gone.
    expect(persistedReceipt.binding).toMatchObject({ operation: 'op-0', providerRequestId: 'req-0' })
    expect(persistedReceipt.binding).not.toHaveProperty('lookupOutcome')
    expect(result.actionReceipts.at(-1)).toMatchObject({ toolId: 'tool-39', outcome: 'success' })
  })
});
