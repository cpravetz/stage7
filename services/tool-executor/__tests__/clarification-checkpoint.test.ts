import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const checkpointDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-checkpoints-'));
process.env.CHECKPOINT_STORE_DIR = checkpointDir;
process.env.EXECUTION_RECORD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-d6-exec-'));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ToolExecutor } = require('../src/services/ToolExecutor') as { ToolExecutor: new (registry: Map<string, any>) => any };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createDeclarativeCodeSkill } = require('../src/adk/code-skill-factory') as Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ClarificationCheckpointStore } = require('../src/services/ClarificationCheckpointStore') as Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { TriggerScheduler } = require('../src/services/TriggerScheduler') as Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createInMemoryTriggerRecordStore } = require('../src/services/TriggerRecordStore') as Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const toolsRouter = require('../src/routes/tools').default;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const express = require('express');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require('supertest');

/**
 * Checkpointed clarification (OD-35 D6): a run that needs a human answer ends
 * with an `awaiting_input` result and a resumable checkpoint — modeled on the
 * pending-approval pause→persist→resume — instead of blocking. The synchronous
 * ctx.chat.ask refusal stays: the checkpoint is the run-level alternative.
 */
describe('checkpointed clarification (OD-35 D6)', () => {
  afterAll(() => {
    fs.rmSync(checkpointDir, { recursive: true, force: true });
    fs.rmSync(process.env.EXECUTION_RECORD_DIR!, { recursive: true, force: true });
  });

  const store = () => new ClarificationCheckpointStore(checkpointDir);

  // One sample skill: it asks which ledger to read, then echoes the answer.
  const ledgerSkill = createDeclarativeCodeSkill({
    id: 'd6-ask-ledger',
    name: 'D6 Ask Ledger',
    description: 'Asks which ledger to read, then reads it',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: {} },
    handler: async function handler(input: any, ctx: any) {
      if (!input || !input.ledgerName) {
        return ctx.emit.awaitInput('Which ledger should I read?', { inputField: 'ledgerName' });
      }
      return ctx.emit.success({ data: { ledger: input.ledgerName } });
    },
  });

  const freshId = () => `exec_d6_${Date.now()}_${Math.floor(Math.random() * 1e9)}`;

  // The sandbox's stdout reaches the execution as a string under `output`; the
  // factory wrapper may print the envelope more than once, so take the last
  // parsable JSON line — the same reading the executor's pause gate uses.
  const emitted = (result: { output?: { output?: unknown } }): Record<string, any> | undefined => {
    const raw = result.output?.output;
    if (typeof raw !== 'string') return typeof raw === 'object' && raw !== null ? raw as Record<string, any> : undefined;
    const lines = raw.split('\n').filter((l) => l.trim().startsWith('{'));
    for (let i = lines.length - 1; i >= 0; i--) {
      try { return JSON.parse(lines[i]!); } catch { /* keep scanning */ }
    }
    return undefined;
  };

  it('ends an awaiting-input run with a waiting checkpoint and the waiting-on-user state', async () => {
    const registry = new Map<string, any>();
    registry.set(ledgerSkill.id, ledgerSkill);
    const executor = new ToolExecutor(registry);

    const result = await executor.execute(ledgerSkill, {}, { executionId: freshId() });

    expect(result.status).toBe('awaiting_input');
    expect(result.workflowState).toBe('waiting-on-user');
    expect(emitted(result)).toMatchObject({ status: 'awaiting-input' });
    expect(emitted(result)?.awaitingInput).toMatchObject({ question: 'Which ledger should I read?', inputField: 'ledgerName' });

    const checkpoint = await store().get(result.executionId);
    expect(checkpoint).toMatchObject({
      toolId: 'd6-ask-ledger',
      status: 'waiting',
      question: 'Which ledger should I read?',
      inputField: 'ledgerName',
    });
  });

  it('resumes the checkpoint with the answer and completes the work', async () => {
    const registry = new Map<string, any>();
    registry.set(ledgerSkill.id, ledgerSkill);
    const executor = new ToolExecutor(registry);

    const paused = await executor.execute(ledgerSkill, {}, { executionId: freshId() });
    expect(paused.status).toBe('awaiting_input');

    const resumed = await executor.resumeClarification(paused.executionId, 'travel', 'admin');
    expect(resumed.status).toBe('completed');
    expect(emitted(resumed)?.data).toMatchObject({ ledger: 'travel' });
    // The resumed run is a fresh execution, not a replay of the paused one.
    expect(resumed.executionId).not.toBe(paused.executionId);

    const checkpoint = await store().get(paused.executionId);
    expect(checkpoint).toMatchObject({
      status: 'answered',
      answer: 'travel',
      answeredBy: 'admin',
      resumedExecutionId: resumed.executionId,
    });
  });

  it('refuses a second answer on an already-answered checkpoint', async () => {
    const registry = new Map<string, any>();
    registry.set(ledgerSkill.id, ledgerSkill);
    const executor = new ToolExecutor(registry);

    const paused = await executor.execute(ledgerSkill, {}, { executionId: freshId() });
    await executor.resumeClarification(paused.executionId, 'first');

    await expect(executor.resumeClarification(paused.executionId, 'second')).rejects.toThrow('not waiting');
  });

  it('keeps the synchronous ctx.chat.ask refusal — no mid-run blocking', async () => {
    const askTool = createDeclarativeCodeSkill({
      id: 'd6-chat-ask',
      name: 'D6 Chat Ask',
      description: 'Tries to block on a chat reply',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
      handler: async function handler(_input: any, ctx: any) {
        return ctx.chat.ask('Can I block on this?');
      },
    });
    const registry = new Map<string, any>();
    registry.set(askTool.id, askTool);
    const executor = new ToolExecutor(registry);

    const result = await executor.execute(askTool, {}, { executionId: freshId() });
    expect(result.status).toBe('failed');
    // The refusal text travels in the emitted envelope (the dispatcher maps a
    // `status: failed` envelope to its generic failure message — pre-existing
    // behavior, unchanged by D6).
    expect(emitted(result)?.error).toContain('ctx.chat.ask cannot pause a run');
    // The refusal left no checkpoint behind (the ledger skill's earlier open
    // question from the first test stays waiting — only this tool's queue matters).
    const waiting = await store().list('waiting');
    expect(waiting.filter((c: { toolId?: string }) => c.toolId === 'd6-chat-ask')).toHaveLength(0);
  });

  it('surfaces open questions on the workspace checkpoints endpoint', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/tools', toolsRouter);

    const registry = new Map<string, any>();
    registry.set(ledgerSkill.id, ledgerSkill);
    const executor = new ToolExecutor(registry);
    const paused = await executor.execute(ledgerSkill, {}, { executionId: freshId() });

    const res = await request(app).get('/api/tools/checkpoints');
    expect(res.status).toBe(200);
    const listed = res.body.checkpoints as Array<Record<string, unknown>>;
    expect(listed.some((c) => c.executionId === paused.executionId)).toBe(true);
  });

  describe('TriggerScheduler suppression', () => {
    const scheduleTrigger = (cron: string) => ({ kind: 'schedule', cron });
    const schedulerTool = (id: string) => ({
      id,
      name: id,
      description: '',
      type: 'code',
      manifest: {},
      isSkill: true,
      triggers: [scheduleTrigger('0 9 * * 1')],
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });
    const AT_0905 = new Date(2026, 9, 5, 9, 5, 0, 0);
    const makeScheduler = (checkpoints: { list: (status?: string) => Promise<Array<Record<string, unknown>>>; get: (id: string) => Promise<Record<string, unknown> | undefined>; resolve: (id: string, status: string, patch?: Record<string, unknown>) => Promise<unknown> }, now = AT_0905) => {
      const calls: Array<Record<string, unknown>> = [];
      const scheduler = new TriggerScheduler({
        getTools: () => [schedulerTool('d6-ask-ledger')],
        getWorkflows: () => [{ assistant: 'finance', productObject: 'thing', flow: '', skills: [schedulerTool('d6-ask-ledger')] }],
        store: createInMemoryTriggerRecordStore(),
        checkpoints,
        now: () => now,
        execute: async (skill: any, input: any, opts: any) => {
          calls.push({ toolId: skill.id, input, assistantId: opts.assistantId });
          return {
            executionId: freshId(),
            toolId: skill.id,
            input,
            status: 'completed',
            startedAt: now,
            completedAt: now,
          };
        },
      });
      return { scheduler, calls };
    };

    it('skips a due trigger while its question is still open', async () => {
      const checkpoints = store();
      await checkpoints.save({
        executionId: 'exec_d6_open_1',
        toolId: 'd6-ask-ledger',
        toolName: 'D6 Ask Ledger',
        status: 'waiting',
        question: 'Which ledger?',
        inputField: 'ledgerName',
        input: {},
        triggerKey: 'blueprint:d6-ask-ledger',
        createdAt: new Date(AT_0905.getTime() - 1000).toISOString(),
        expiresAt: new Date(AT_0905.getTime() + 86400000).toISOString(),
      });

      const { scheduler, calls } = makeScheduler(checkpoints);
      const results = await scheduler.tick();

      expect(calls).toHaveLength(0);
      expect(results[0]).toMatchObject({ status: 'skipped' });
      expect(String(results[0].reason)).toContain('awaiting user input');
    });

    it('sweeps an expired question and lets the next occurrence fire', async () => {
      const checkpoints = store();
      // A distinct trigger key so the open question from the suppression test
      // above does not block this occurrence.
      await checkpoints.save({
        executionId: 'exec_d6_stale_1',
        toolId: 'd6-sweep-ledger',
        toolName: 'D6 Sweep Ledger',
        status: 'waiting',
        question: 'Which ledger?',
        inputField: 'ledgerName',
        input: {},
        triggerKey: 'blueprint:d6-sweep-ledger',
        createdAt: new Date(AT_0905.getTime() - 9 * 86400000).toISOString(),
        expiresAt: new Date(AT_0905.getTime() - 86400000).toISOString(),
      });

      const calls: Array<Record<string, unknown>> = [];
      const scheduler = new TriggerScheduler({
        getTools: () => [schedulerTool('d6-sweep-ledger')],
        getWorkflows: () => [{ assistant: 'finance', productObject: 'thing', flow: '', skills: [schedulerTool('d6-sweep-ledger')] }],
        store: createInMemoryTriggerRecordStore(),
        checkpoints,
        now: () => AT_0905,
        execute: async (skill: any, input: any, opts: any) => {
          calls.push({ toolId: skill.id, input, assistantId: opts.assistantId });
          return {
            executionId: freshId(),
            toolId: skill.id,
            input,
            status: 'completed',
            startedAt: AT_0905,
            completedAt: AT_0905,
          };
        },
      });
      const results = await scheduler.tick();

      expect(calls).toHaveLength(1);
      const swept = await checkpoints.get('exec_d6_stale_1');
      expect(swept?.status).toBe('expired');
      expect(results[0]).toMatchObject({ status: 'completed' });
    });
  });
});
