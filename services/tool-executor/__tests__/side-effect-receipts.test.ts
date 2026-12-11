import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// The record dir must exist before the store reads it; the store resolves it
// lazily per call, but seeding before the executor constructs is simplest.
const recordDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-receipts-'));
process.env.EXECUTION_RECORD_DIR = recordDir;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } = require('../src/adk/code-skill-factory') as Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createExecutionRecordStore } = require('../src/services/ExecutionRecordStore') as Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { sideEffectClassOf } = require('../src/adk/contracts') as Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ToolExecutor } = require('../src/services/ToolExecutor') as { ToolExecutor: new (registry: Map<string, any>) => { execute: (t: any, i: any, o?: any) => Promise<any> } };

/**
 * Side-effect receipts (OD-35 D7): a run whose handler was reached leaves a
 * receipt saying so. A re-attempt on that execution id — retry or heal rerun —
 * consults the receipt first: an `external-side-effect` Skill is never
 * re-executed, while `read` and `idempotent-write` Skills may be.
 *
 * The observable side effect is the handler's own output: it echoes the run
 * count it was handed (`prevRuns`) plus one. A blocked re-attempt returns the
 * stored record's original output untouched; a re-executed one produces a new
 * count.
 */
describe('side-effect receipts gate re-attempts (OD-35 D7)', () => {
  const originalRecordDir = process.env.EXECUTION_RECORD_DIR;

  afterAll(() => {
    if (originalRecordDir === undefined) delete process.env.EXECUTION_RECORD_DIR;
    else process.env.EXECUTION_RECORD_DIR = originalRecordDir;
    fs.rmSync(recordDir, { recursive: true, force: true });
  });

  const textSchema = () => createSchemaRecord({ prevRuns: SchemaProps.number(), seed: SchemaProps.text() });
  const successSchema = () => createSchemaRecord({ success: SchemaProps.boolean(), runs: SchemaProps.number() });

  const countingTool = (id: string, extra: Record<string, unknown>) =>
    createDeclarativeCodeSkill({
      id,
      name: 'Receipt Tool',
      description: 'Echoes the run count it was handed, incremented',
      inputSchema: textSchema(),
      outputSchema: successSchema(),
      handler: async function handler(input: any) {
        return { success: true, runs: ((input && input.prevRuns) || 0) + 1 };
      },
      ...extra,
    });

  const seedCrashReceipt = (executionId: string, toolId: string, output: unknown) =>
    createExecutionRecordStore().save({
      executionId,
      idempotencyKey: executionId,
      toolId,
      toolName: 'Receipt Tool',
      input: { seed: 'x', prevRuns: 7 },
      status: 'in_progress',
      startedAt: new Date(),
      output,
      metadata: { handlerReached: true },
      version: 1,
    });

  // Sandbox results come back wrapped: `output` is a JSON string of the
  // handler's return plus envelope fields.
  const handlerRuns = (result: any): number | undefined => {
    const raw = typeof result?.output === 'string' ? result.output : result?.output?.output;
    return raw ? (JSON.parse(raw) as { runs?: number }).runs : result?.output?.runs;
  };

  it('an unclassified Tool defaults to external-side-effect', () => {
    expect(sideEffectClassOf(countingTool('receipt-default-probe', {}))).toBe('external-side-effect');
    expect(sideEffectClassOf(countingTool('receipt-read-probe', { sideEffectClass: 'read' }))).toBe('read');
  });

  it('a completed run leaves a receipt that the handler was reached', async () => {
    const tool = countingTool('receipt-reached', {});
    const executor = new ToolExecutor(new Map());
    const result = await executor.execute(tool, { seed: 'x', prevRuns: 0 }, { executionId: 'exec-receipt-reached' });
    expect(handlerRuns(result)).toBe(1);
    const record = await createExecutionRecordStore().get('exec-receipt-reached');
    expect(record.metadata?.handlerReached).toBe(true);
  });

  it('a retried external-side-effect tool does not re-execute its side effect', async () => {
    const tool = countingTool('receipt-blocked', {});
    // Seed the receipt the way a crash mid-dispatch leaves it: the handler was
    // reached and produced runs=7, the run never reached a terminal status.
    await seedCrashReceipt('exec-receipt-crash', 'receipt-blocked', { success: true, runs: 7 });
    const registry = new Map<string, any>();
    registry.set(tool.id, tool);
    const executor = new ToolExecutor(registry);

    // The retry path (resumePending) is exactly how a retry/heal re-attempt
    // arrives; the receipt must stop it before the handler runs again — a
    // re-execution would produce runs=8, the stored record still says 7.
    const result = await executor.execute(tool, { seed: 'x', prevRuns: 7 }, { executionId: 'exec-receipt-crash', resumePending: true });
    expect(result.status).toBe('in_progress');
    // The stored record's original output, untouched: no re-execution happened.
    expect(handlerRuns(result)).toBe(7);
    expect(result.reconciliation?.duplicatePrevented).toBe(true);
    expect(result.reconciliation?.note).toMatch(/receipt/i);
  });

  it('a retried idempotent-write tool may re-execute', async () => {
    const tool = countingTool('receipt-idem', { sideEffectClass: 'idempotent-write' });
    await seedCrashReceipt('exec-receipt-idem', 'receipt-idem', { success: true, runs: 7 });
    const registry = new Map<string, any>();
    registry.set(tool.id, tool);
    const executor = new ToolExecutor(registry);

    const result = await executor.execute(tool, { seed: 'x', prevRuns: 7 }, { executionId: 'exec-receipt-idem', resumePending: true });
    expect(result.status).toBe('completed');
    expect(handlerRuns(result)).toBe(8);
  });
});
