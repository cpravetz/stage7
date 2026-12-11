import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import request from 'supertest';
import express from 'express';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ToolExecutor } = require('../src/services/ToolExecutor') as { ToolExecutor: new (registry: Map<string, any>) => { execute: (t: any, i: any, o?: any) => Promise<any> } };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { CapabilityBudgetStore, budgetRefusalReason, isRuntimeCompiledSkill, resolveEndpointHost, DEFAULT_BUDGET_TTL_MS } = require('../src/services/CapabilityBudgetStore') as Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const compileRouter = require('../src/routes/skill-compilation').default;

const budgetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-budgets-'));
const skillOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-skills-'));
process.env.TOOL_BUDGET_STORE_DIR = budgetDir;
process.env.TOOL_GRANT_STORE_DIR = budgetDir;
process.env.BRAIN_URL = 'http://brain-mock:3100';

/**
 * Capability budgets (OD-35 D4): runtime-compiled skills run only under a
 * budget that has been promoted through review, whose TTL has not lapsed, and
 * whose host allowlist — binding native/MCP endpoints only, since the code
 * sandbox has no network — admits the run.
 */
describe('capability budgets (OD-35 D4)', () => {
  afterAll(() => {
    fs.rmSync(budgetDir, { recursive: true, force: true });
    fs.rmSync(skillOutDir, { recursive: true, force: true });
  });

  const makeBudget = () => new CapabilityBudgetStore(budgetDir);

  describe('budget persistence and the promotion workflow', () => {
    it('round-trips a budget through the store beside the grant store', () => {
      const store = makeBudget();
      const created = store.createGenerated({ toolId: 'tool-rt', toolName: 'Round Trip', createdBy: 'career' });

      const reloaded = new CapabilityBudgetStore(budgetDir).get(created.id) as Record<string, any>;
      expect(reloaded).toMatchObject({
        id: created.id,
        toolId: 'tool-rt',
        status: 'generated',
        createdBy: 'career',
      });
      expect(reloaded.expiresAt.getTime()).toBeGreaterThan(Date.now() + DEFAULT_BUDGET_TTL_MS - 5_000);
    });

    it('promotes generated → reviewed with the review constraints applied', () => {
      const store = makeBudget();
      const created = store.createGenerated({ toolId: 'tool-promote', toolName: 'Promote', createdBy: 'career' });
      const promoted = store.promote(created.id, {
        reviewedBy: 'admin',
        allowedHosts: ['api.example.com'],
        readWriteScopes: ['ledger/default'],
      }) as Record<string, any>;
      expect(promoted).toMatchObject({
        status: 'reviewed',
        promotedBy: 'admin',
        allowedHosts: ['api.example.com'],
        readWriteScopes: ['ledger/default'],
      });
      // Promotion is one-way: an already-reviewed budget cannot be re-promoted.
      expect(store.promote(created.id, { reviewedBy: 'admin' })).toBeNull();
    });
  });

  describe('the pure dispatch gate', () => {
    const reviewed = (over: Record<string, unknown> = {}) => ({
      id: 'budget_x', toolId: 'tool-gate', toolName: 'Gate', status: 'reviewed',
      allowedHosts: [] as string[], readWriteScopes: [] as string[],
      createdAt: new Date(Date.now() - 1_000), createdBy: 'career', ...over,
    });

    it.each([
      ['refuses a missing budget', undefined, 'no capability budget on file'],
      ['refuses an unreviewed (generated) budget', { status: 'generated' }, 'awaiting review'],
      ['refuses a revoked budget', { status: 'revoked' }, 'revoked'],
      ['refuses an expired budget', { expiresAt: new Date(Date.now() - 1) }, 'expired'],
    ])('%s', (_label, over, reason) => {
      expect(budgetRefusalReason(over ? reviewed(over) : undefined, new Date())).toContain(reason as string);
    });

    it('admits an active reviewed budget and binds host allowlists to native/MCP', () => {
      expect(budgetRefusalReason(reviewed(), new Date())).toBeNull();
      expect(budgetRefusalReason(reviewed({ allowedHosts: ['api.example.com'] }), new Date(), 'api.example.com')).toBeNull();
      expect(budgetRefusalReason(reviewed({ allowedHosts: ['api.example.com'] }), new Date(), 'evil.example.net'))
        .toContain('not in the capability budget');
      // An empty allowlist binds nothing.
      expect(budgetRefusalReason(reviewed(), new Date(), 'anything.example.net')).toBeNull();
      // Fail closed (review D4): an endpoint no host can be parsed from is
      // refused, not waved through an unenforced allowlist — while a budget
      // with no allowlist still admits it, because there is nothing to bind.
      expect(budgetRefusalReason(reviewed({ allowedHosts: ['api.example.com'] }), new Date(), undefined, 'not a valid url'))
        .toContain('not a valid URL');
      expect(budgetRefusalReason(reviewed(), new Date(), undefined, 'not a valid url')).toBeNull();
    });
  });

  describe('runtime-compiled recognition and host resolution', () => {
    it('recognizes compiler-stamped manifests only, and resolves the endpoint host', () => {
      const compiled = { manifest: { generatedBy: 'mission-to-skill-compiler' } };
      const handAuthored = { manifest: { generatedBy: 'hand' } };
      expect(isRuntimeCompiledSkill(compiled as any)).toBe(true);
      expect(isRuntimeCompiledSkill(handAuthored as any)).toBe(false);
      expect(resolveEndpointHost({ externalConfig: { endpoint: 'https://api.example.com/v1' } } as any)).toEqual({ host: 'api.example.com' });
      // A declared endpoint that is not a valid URL is reported, so the gate
      // can refuse it rather than skip the allowlist check (review D4).
      expect(resolveEndpointHost({ externalConfig: { endpoint: 'not a valid url' } } as any)).toEqual({ unparseable: 'not a valid url' });
      expect(resolveEndpointHost({ externalConfig: {} } as any)).toEqual({});
    });
  });

  describe('the compile route creates a budget; the promote endpoint advances it', () => {
    const app = express();
    app.use(express.json());
    app.use('/api/skills', compileRouter);

    const trajectory = {
      missionId: 'm-budget',
      assistantId: 'career',
      goalDescription: 'Summarize job postings',
      steps: [{
        stepId: 's1',
        agentRole: 'Analyst',
        toolName: 'summarize',
        inputParameters: { text: 'posting' },
        outputResult: { summary: 'ok' },
        executionDurationMs: 10,
        status: 'SUCCESS',
      }],
      finalDeliverableSummary: 'summary of postings',
      totalTokensUsed: 100,
    };
    const synthesis = {
      skillName: 'posting-summary',
      description: 'Summarizes a posting',
      inputSchemaFields: { posting: 'string' },
      outputSchemaFields: { summary: 'string' },
      implementation: 'const r = __tool_input.posting || ""; console.log(JSON.stringify({ success: true, data: { summary: r.toUpperCase() } }));',
      requiredEnvVars: [],
    };

    it('compiles, registers, and persists a generated budget for the new skill', async () => {
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ content: JSON.stringify(synthesis) }),
      });
      jest.spyOn(global, 'fetch').mockImplementation(fetchMock as unknown as typeof fetch);

      const res = await request(app)
        .post('/api/skills/compile-skill')
        .send({
          trajectory,
          targetSkillName: 'posting-summary',
          targetCategory: 'career',
          description: 'Summarizes a posting',
          authorAssistantId: 'career',
          enforceStrictSchemas: true,
        });

      (global.fetch as jest.Mock).mockRestore();
      expect(res.status).toBe(201);
      expect(res.body.budget).toMatchObject({ status: 'generated', toolId: res.body.skill.skillId, createdBy: 'career' });

      // The route writes the compiled skill into the source tree; remove the
      // file this test produced so the checkout stays clean.
      const generatedDir = path.join(__dirname, '..', 'src', 'assistants', 'career', 'skills', 'generated');
      await fs.promises.rm(path.join(generatedDir, `${res.body.skill.skillId}.ts`), { force: true });
      // rmdir succeeds only when the directory is empty, so any pre-existing
      // generated skills elsewhere in the tree are untouched.
      await fs.promises.rmdir(generatedDir).catch(() => undefined);
      await fs.promises.rmdir(path.join(__dirname, '..', 'src', 'assistants', 'career', 'skills')).catch(() => undefined);

      // The budget on the response is the one on disk beside the grant store.
      const persisted = makeBudget().latestForTool(res.body.skill.skillId) as Record<string, any>;
      expect(persisted.id).toBe(res.body.budget.id);
    });

    it('promotes the generated budget through the review endpoint', async () => {
      const store = makeBudget();
      const created = store.createGenerated({ toolId: 'tool-endpoint', toolName: 'Endpoint', createdBy: 'career' });

      const res = await request(app)
        .post('/api/skills/promote-budget')
        .send({ budgetId: created.id, reviewedBy: 'admin', allowedHosts: ['api.example.com'], ttlDays: 30 });
      expect(res.status).toBe(200);
      expect(res.body.budget).toMatchObject({ status: 'reviewed', promotedBy: 'admin', allowedHosts: ['api.example.com'] });

      const reloaded = new CapabilityBudgetStore(budgetDir).get(created.id) as Record<string, any>;
      expect(reloaded.status).toBe('reviewed');
    });

    it('rejects promotion of an unknown budget', async () => {
      const res = await request(app)
        .post('/api/skills/promote-budget')
        .send({ budgetId: 'budget_missing', reviewedBy: 'admin' });
      expect(res.status).toBe(404);
    });
  });

  describe('expired-budget refusal at dispatch', () => {
    const compiledTool = (id: string) => ({
      id,
      name: 'Budgeted Skill',
      type: 'code',
      description: 'A runtime-compiled skill',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
      isSkill: true,
      manifest: {
        language: 'javascript',
        entrypoint: 'index.js',
        sourceCode: 'console.log(JSON.stringify({ success: true, data: { ran: true } }));',
        generatedBy: 'mission-to-skill-compiler',
      },
    });

    it('fails the run with the refusal — an expired budget never reaches the handler', async () => {
      const store = makeBudget();
      const tool = compiledTool('budget-expired-skill');
      // Reviewed but past its TTL: the gate's status check passes and the TTL
      // check is what refuses this run.
      const budget = store.createGenerated({ toolId: tool.id, toolName: tool.name, createdBy: 'career' });
      budget.status = 'reviewed';
      budget.promotedAt = new Date();
      budget.promotedBy = 'admin';
      budget.expiresAt = new Date(Date.now() - 1_000);
      store.save(budget);

      const registry = new Map<string, any>();
      registry.set(tool.id, tool);
      // Fresh execution id: the execution-record store persists across runs, so
      // a reused id would replay the earlier failed record instead of
      // re-consulting the budget (same trap the D8 fan-out tests hit).
      const result = await new ToolExecutor(registry).execute(tool as any, {}, { executionId: `exec-budget-expired-${Date.now()}-${process.pid}` });

      expect(result.status).toBe('failed');
      expect(result.error).toContain('capability budget has expired');
    });

    it('fails the run while the budget is still awaiting review, and runs once reviewed', async () => {
      const store = makeBudget();
      const tool = compiledTool('budget-promote-skill');
      const created = store.createGenerated({ toolId: tool.id, toolName: tool.name, createdBy: 'career' });

      const registry = new Map<string, any>();
      registry.set(tool.id, tool);
      const executor = new ToolExecutor(registry);

      const runId = `${Date.now()}-${process.pid}`;
      const unreviewed = await executor.execute(tool as any, {}, { executionId: `exec-budget-unreviewed-${runId}` });
      expect(unreviewed.status).toBe('failed');
      expect(unreviewed.error).toContain('awaiting review');

      store.promote(created.id, { reviewedBy: 'admin' });
      const reviewedRun = await executor.execute(tool as any, {}, { executionId: `exec-budget-reviewed-${runId}` });
      expect(reviewedRun.status).toBe('completed');
    });

    it('fails the run when the allowlist cannot bind an unparseable endpoint — refused, not skipped (review D4)', async () => {
      const store = makeBudget();
      const tool = { ...compiledTool('budget-unparseable-endpoint'), externalConfig: { endpoint: 'not a valid url' } };
      const created = store.createGenerated({ toolId: tool.id, toolName: tool.name, createdBy: 'career' });
      // Reviewed with an allowlist: the status and TTL checks pass, so the
      // unparseable endpoint is the only thing standing between this run and
      // the handler — and it must stop the run, not let it through unbound.
      store.promote(created.id, { reviewedBy: 'admin', allowedHosts: ['api.example.com'] });

      const registry = new Map<string, any>();
      registry.set(tool.id, tool);
      const result = await new ToolExecutor(registry).execute(tool as any, {}, { executionId: `exec-budget-unparseable-${Date.now()}-${process.pid}` });

      expect(result.status).toBe('failed');
      expect(result.error).toContain('not a valid URL');
    });
  });
});
