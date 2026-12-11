import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } = require('../src/adk/code-skill-factory') as Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { runSkillInHarness, MockStore, ScriptedLlm, ScriptedKnowledge, ScriptedChat, RecordingDelegate } = require('../src/adk/testing') as Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ToolExecutor } = require('../src/services/ToolExecutor') as { ToolExecutor: new (registry: Map<string, any>) => { execute: (t: any, i: any, o?: any) => Promise<any> } };

const recordDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-harness-'));
process.env.EXECUTION_RECORD_DIR = recordDir;

/**
 * The dry-run harness (OD-35 D3): mock ports with faithful conflict semantics,
 * a runner that drives the real shared runtime in-process with injected
 * transports, and parity — the same skill produces the same emitted result
 * through the harness and through the real sandbox.
 */
describe('adk/testing dry-run harness (OD-35 D3)', () => {
  afterAll(() => {
    fs.rmSync(recordDir, { recursive: true, force: true });
  });

  const textSchema = () => createSchemaRecord({ seed: SchemaProps.text() });
  const successSchema = () => createSchemaRecord({ success: SchemaProps.boolean(), score: SchemaProps.number() });

  describe('MockStore _rev conflict semantics', () => {
    it('stamps revs on create and rejects a stale-rev save with a 409-shaped conflict', () => {
      const store = new MockStore();
      const first = store.save('listings/default', { items: ['a'] });
      expect(first).toMatchObject({ ok: true, key: 'listings/default', rev: 1 });

      // A write carrying the current rev is accepted and bumps the rev.
      const loaded = store.load('listings/default') as { _rev: number; items: string[] };
      const second = store.save('listings/default', { ...loaded, items: ['a', 'b'] });
      expect(second).toMatchObject({ ok: true, rev: 2 });

      // A write carrying the OLD rev is rejected, not silently applied.
      const stale = store.save('listings/default', { ...loaded, items: ['c'] });
      expect(stale).toMatchObject({ ok: false, status: 409, expectedRev: 2, gotRev: 1 });
      // The accepted write survived the rejected one.
      expect((store.peek('listings/default') as { items: string[] }).items).toEqual(['a', 'b']);
    });
  });

  describe('runSkillInHarness drives the real runtime with injected transports', () => {
    const skill = createDeclarativeCodeSkill({
      id: 'harness-sample-skill',
      name: 'Harness Sample',
      description: 'Queries knowledge, asks the llm, delegates, notifies',
      inputSchema: textSchema(),
      outputSchema: successSchema(),
      handler: async function handler(input: any, ctx: any) {
        const hits = await ctx.knowledge.query('resume guidance');
        const reply = await ctx.llm.generateStructured('score the resume');
        await ctx.delegate('harness-understudy', { seed: input.seed });
        await ctx.chat.notify('dry run progress');
        const prior = ctx.store.load('scores/default', { best: 0 });
        ctx.store.save('scores/default', { best: Math.max(prior.best ?? 0, reply.score) });
        return { success: true, score: reply.score, hitCount: hits.length };
      },
    });

    it('runs the handler against the scripted ports and records every call', async () => {
      const llm = new ScriptedLlm([{ reply: { score: 0.82 } }]);
      const knowledge = new ScriptedKnowledge([
        { text: 'quantify impact', source: 'resume-guide' },
        { text: 'keep it to one page', source: 'resume-guide' },
      ]);
      const chat = new ScriptedChat();
      const delegate = new RecordingDelegate();
      delegate.register('harness-understudy', (input: any) => ({ success: true, echoed: input.seed }));
      const store = new MockStore();

      const result = await runSkillInHarness(skill, {
        input: { seed: 'x' },
        llm,
        knowledge,
        chat,
        delegate,
        store,
        executionId: 'exec-harness-1',
        assistantId: 'career',
      });

      expect(result.success).toBe(true);
      expect(result.output).toMatchObject({ score: 0.82, hitCount: 2 });

      // Every port call went through the injected transport, not the network.
      expect(llm.calls).toHaveLength(1);
      expect(llm.calls[0].prompt).toBe('score the resume');
      expect(knowledge.queries).toEqual([{ text: 'resume guidance', topK: 5 }]);
      expect(chat.notifications).toEqual(['dry run progress']);
      expect(delegate.calls).toEqual([{ toolId: 'harness-understudy', input: { seed: 'x' } }]);

      // The handler's store write landed in the in-memory store.
      expect(store.peek('scores/default')).toMatchObject({ best: 0.82, _rev: 1 });
    });

    it('reports a handler failure through the same emit channel the sandbox uses', async () => {
      const failing = createDeclarativeCodeSkill({
        id: 'harness-failing-skill',
        name: 'Harness Failing',
        description: 'Throws after looking something up',
        inputSchema: textSchema(),
        outputSchema: successSchema(),
        handler: async function handler() {
          throw new Error('the lookup service is unreachable');
        },
      });
      const result = await runSkillInHarness(failing, { input: { seed: 'x' } });
      expect(result.success).toBe(false);
      expect(result.error).toContain('the lookup service is unreachable');
    });
  });

  describe('harness-vs-sandbox parity', () => {
    // One sample skill, two runners, one emitted result: the parity contract
    // the harness exists to keep.
    const sample = createDeclarativeCodeSkill({
      id: 'parity-sample-skill',
      name: 'Parity Sample',
      description: 'Pure computation, no ports: the baseline both runners must agree on',
      inputSchema: textSchema(),
      outputSchema: successSchema(),
      handler: async function handler(input: any) {
        const seed = String(input?.seed ?? '');
        return { success: true, score: seed.length / 100 };
      },
    });

    it('emits the same result through the harness and the sandbox', async () => {
      const input = { seed: 'abcdefgh' }; // score 0.08 on both runners

      const harnessResult = await runSkillInHarness(sample, { input });
      expect(harnessResult.success).toBe(true);

      const registry = new Map<string, any>();
      registry.set(sample.id, sample);
      const sandboxResult = await new ToolExecutor(registry).execute(sample, input, { executionId: 'exec-parity-sandbox' });

      const harnessParsed = typeof harnessResult.output?.output === 'string'
        ? JSON.parse(harnessResult.output.output as string)
        : harnessResult.output;
      const sandboxParsed = typeof sandboxResult.output?.output === 'string'
        ? JSON.parse(sandboxResult.output.output)
        : sandboxResult.output;

      // Same emitted score, same success, through both runners.
      expect(harnessParsed).toMatchObject({ success: true, score: sandboxParsed.score });
      expect(sandboxParsed).toMatchObject({ success: true, score: 0.08 });
    });
  });
});
