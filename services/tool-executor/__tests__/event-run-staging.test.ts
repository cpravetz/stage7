/**
 * Event-run staging (Audit 1, Fix A).
 *
 * The dispatcher used to hand an event-triggered run `{ upstreamData,
 * workspaceId }` and nothing about that run — envelope or result — was
 * persisted anywhere unless the Skill itself saved. These tests pin the new
 * contract at the dispatcher boundary: the envelope is staged durably BEFORE
 * the run, the outcome is recorded on the same entry AFTER it, a staging
 * failure never blocks the run, and the staged records live in an internal
 * collection pickers never read.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ToolEventDispatcher } from '../src/services/ToolEventDispatcher';
import { createInMemoryEventLog } from '../src/services/EventLog';
import {
  EVENT_STAGE_COLLECTION,
  MAX_STAGED_RUNS,
  classifyRunOutcome,
  eventStageKey,
  upsertStagedRun,
  type EventStageRecord,
  type EventStageRun,
} from '../src/services/EventRunStaging';
import { loadSkillStoreRecord, writeSkillStoreMirrorFile } from '../src/services/skillStoreRecords';
import { Tool } from '../src/types';

const ORIGINAL_SKILL_STORE_DIR = process.env.SKILL_STORE_DIR;
const ORIGINAL_ARTIFACTS_URL = process.env.ARTIFACTS_URL;
let storeRoot: string;

function eventTool(id: string, eventId: string): Tool {
  return {
    id,
    name: id,
    description: 'Event-triggered test skill',
    type: 'code',
    manifest: { sourceCode: 'console.log("{}");' },
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: {} },
    createdAt: new Date(),
    updatedAt: new Date(),
    triggers: [{ kind: 'event', eventId }],
  };
}

function dispatcherFor(
  registry: Map<string, Tool>,
  nestedExecutor: (toolId: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>,
): ToolEventDispatcher {
  return new ToolEventDispatcher(registry, createInMemoryEventLog(), nestedExecutor);
}

async function stagedRecord(skillId: string, owner: string): Promise<EventStageRecord | null> {
  const key = eventStageKey(skillId);
  if (!key) throw new Error('staging key was rejected');
  const wrapper = await loadSkillStoreRecord(EVENT_STAGE_COLLECTION, key, owner);
  return wrapper && wrapper.data !== undefined ? (wrapper.data as EventStageRecord) : null;
}

beforeAll(() => {
  storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-event-staging-'));
  // No ARTIFACTS_URL: the artifacts copy is intentionally unreachable, which is
  // the common local case — the local mirror is the store under test.
  delete process.env.ARTIFACTS_URL;
  process.env.SKILL_STORE_DIR = storeRoot;
});

afterAll(() => {
  if (ORIGINAL_SKILL_STORE_DIR === undefined) delete process.env.SKILL_STORE_DIR;
  else process.env.SKILL_STORE_DIR = ORIGINAL_SKILL_STORE_DIR;
  if (ORIGINAL_ARTIFACTS_URL === undefined) delete process.env.ARTIFACTS_URL;
  else process.env.ARTIFACTS_URL = ORIGINAL_ARTIFACTS_URL;
  fs.rmSync(storeRoot, { recursive: true, force: true });
});

describe('dispatcher staging of event-triggered runs', () => {
  it('stages the envelope before the run and records the outcome after, on success', async () => {
    const tool = eventTool('staging-success-skill', 'test.success.event');
    let envelopeSeenByRun: unknown;
    const dispatcher = dispatcherFor(new Map([[tool.id, tool]]), async (_toolId, input) => {
      // The envelope must already be durable when the Skill starts.
      const staged = await stagedRecord(tool.id, 'user-1');
      envelopeSeenByRun = input.upstreamData;
      expect(staged).not.toBeNull();
      expect(staged?.runs).toHaveLength(1);
      expect(staged?.runs[0].outcome).toBe('staged');
      expect(staged?.runs[0].eventId).toBe('test.success.event');
      expect(staged?.runs[0].upstreamData).toEqual({ topic: 'approved draft' });
      return { success: true, data: { echo: 'done' } };
    });

    await dispatcher.dispatchEventTrigger(
      tool,
      { topic: 'approved draft' },
      'ws-1',
      undefined,
      'user-1',
      'test.success.event',
    );

    const record = await stagedRecord(tool.id, 'user-1');
    expect(record?.runs).toHaveLength(1);
    const run = record?.runs[0];
    expect(run?.outcome).toBe('success');
    expect(run?.eventId).toBe('test.success.event');
    expect(run?.upstreamData).toEqual({ topic: 'approved draft' });
    expect(run?.result).toEqual(expect.objectContaining({ success: true }));
    expect(envelopeSeenByRun).toEqual({ topic: 'approved draft' });
  });

  it('marks a failed run failed and keeps its error', async () => {
    const tool = eventTool('staging-failure-skill', 'test.failure.event');
    const dispatcher = dispatcherFor(new Map([[tool.id, tool]]), async () => ({
      success: false,
      error: 'provider returned HTTP 503',
    }));

    await dispatcher.dispatchEventTrigger(tool, { amount: 3 }, 'ws-1', undefined, 'user-1', 'test.failure.event');

    const record = await stagedRecord(tool.id, 'user-1');
    expect(record?.runs).toHaveLength(1);
    expect(record?.runs[0].outcome).toBe('failed');
    expect(record?.runs[0].error).toBe('provider returned HTTP 503');
  });

  it('marks a confirmation refusal aborted — the gated run never acted', async () => {
    const tool = eventTool('staging-gated-skill', 'test.gated.event');
    const dispatcher = dispatcherFor(new Map([[tool.id, tool]]), async () => ({
      success: false,
      error: 'Confirmation required for nested tool: staging-gated-skill',
    }));

    await dispatcher.dispatchEventTrigger(tool, { payload: 'gate scan' }, 'ws-1', undefined, 'user-1', 'test.gated.event');

    const record = await stagedRecord(tool.id, 'user-1');
    expect(record?.runs[0].outcome).toBe('aborted');
    // The payload a gated run never acted on is still on the record.
    expect(record?.runs[0].upstreamData).toEqual({ payload: 'gate scan' });
  });

  it('records failed (not aborted) when a throwing run never reports an outcome', async () => {
    const tool = eventTool('staging-throwing-skill', 'test.throwing.event');
    const dispatcher = dispatcherFor(new Map([[tool.id, tool]]), async () => {
      throw new Error('sandbox crashed');
    });

    // Resolves, not rejects: a downstream break must not fail the upstream run.
    await expect(
      dispatcher.dispatchEventTrigger(tool, { id: 'p-1' }, 'ws-1', undefined, 'user-1', 'test.throwing.event'),
    ).resolves.toBeUndefined();

    const record = await stagedRecord(tool.id, 'user-1');
    expect(record?.runs[0].outcome).toBe('failed');
    expect(record?.runs[0].error).toBe('sandbox crashed');
  });

  it('never blocks the run on a staging failure', async () => {
    const tool = eventTool('staging-unwritable-skill', 'test.unwritable.event');
    // The mirror root is a regular file: every local write fails (ENOTDIR).
    const blocker = path.join(os.tmpdir(), `stage7-staging-blocker-${Date.now()}`);
    fs.writeFileSync(blocker, 'not a directory');
    process.env.SKILL_STORE_DIR = blocker;
    try {
      let ran = false;
      const dispatcher = dispatcherFor(new Map([[tool.id, tool]]), async () => {
        ran = true;
        return { success: true, data: { ok: 1 } };
      });

      await expect(
        dispatcher.dispatchEventTrigger(tool, { k: 'v' }, 'ws-1', undefined, 'user-1', 'test.unwritable.event'),
      ).resolves.toBeUndefined();
      expect(ran).toBe(true);
    } finally {
      fs.rmSync(blocker, { force: true });
      process.env.SKILL_STORE_DIR = storeRoot;
    }
  });

  it('scopes staged traces to the run owner, never across users', async () => {
    const tool = eventTool('staging-scoped-skill', 'test.scoped.event');
    const dispatcher = dispatcherFor(new Map([[tool.id, tool]]), async () => ({ success: true }));

    await dispatcher.dispatchEventTrigger(tool, { k: 'v' }, 'ws-1', undefined, 'user-9', 'test.scoped.event');

    expect(await stagedRecord(tool.id, 'user-9')).not.toBeNull();
    expect(await stagedRecord(tool.id, 'user-1')).toBeNull();
  });

  it('stages ownerless runs into the deployment scope without throwing', async () => {
    const tool = eventTool('staging-ownerless-skill', 'test.ownerless.event');
    const dispatcher = dispatcherFor(new Map([[tool.id, tool]]), async () => ({ success: true }));

    await dispatcher.dispatchEventTrigger(tool, { k: 'v' }, 'ws-1');

    const record = await stagedRecord(tool.id, '_system');
    expect(record?.runs[0].outcome).toBe('success');
  });
});

describe('staging key shape stays internal', () => {
  it('uses a collection no manifest references and a namespaced key', () => {
    expect(EVENT_STAGE_COLLECTION).toBe('internal');
    expect(eventStageKey('healthcare-appointment-patient-intake-dispatcher')).toBe(
      'event-stage/healthcare-appointment-patient-intake-dispatcher',
    );
  });

  it('rejects a skill id that cannot be a key segment', () => {
    expect(eventStageKey('../escape')).toBeNull();
  });
});

describe('upsertStagedRun', () => {
  function run(id: string, outcome: EventStageRun['outcome'] = 'staged'): EventStageRun {
    return {
      id,
      skillId: 's',
      emittedAt: '2026-12-04T00:00:00.000Z',
      upstreamData: null,
      outcome,
      recordedAt: '2026-12-04T00:00:00.000Z',
    };
  }

  it('prepends new runs and replaces by id', () => {
    const first = upsertStagedRun(null, run('a'));
    const second = upsertStagedRun(first, run('b'));
    expect(second.runs.map((r) => r.id)).toEqual(['b', 'a']);

    const replaced = upsertStagedRun(second, run('a', 'success'));
    expect(replaced.runs.map((r) => r.id)).toEqual(['a', 'b']);
    expect(replaced.runs[0].outcome).toBe('success');
  });

  it('caps the history so a chatty trigger cannot grow it away', () => {
    let record: EventStageRecord | null = null;
    for (let i = 0; i < MAX_STAGED_RUNS + 5; i++) {
      record = upsertStagedRun(record, run(`run-${i}`));
    }
    expect(record?.runs).toHaveLength(MAX_STAGED_RUNS);
    expect(record?.runs[0].id).toBe(`run-${MAX_STAGED_RUNS + 4}`);
  });

  it('tolerates a corrupt stored record', () => {
    const repaired = upsertStagedRun({ skillId: 's', runs: 'oops' as unknown as EventStageRun[] }, run('a'));
    expect(repaired.runs.map((r) => r.id)).toEqual(['a']);
  });
});

describe('classifyRunOutcome', () => {
  it('reads success, failure and confirmation refusal off the envelope', () => {
    expect(classifyRunOutcome({ success: true }).outcome).toBe('success');
    expect(classifyRunOutcome(undefined).outcome).toBe('success');
    expect(classifyRunOutcome({ success: false, error: 'HTTP 503' })).toEqual({
      outcome: 'failed',
      error: 'HTTP 503',
    });
    expect(classifyRunOutcome({ success: false }).outcome).toBe('failed');
    expect(classifyRunOutcome({ success: false, error: 'Confirmation required for nested tool: x' })).toEqual({
      outcome: 'aborted',
      error: 'Confirmation required for nested tool: x',
    });
    expect(classifyRunOutcome({ success: false, error: 'Nested execution requires confirmation for x' }).outcome).toBe(
      'aborted',
    );
  });
});

describe('mirror write sink guard', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-mirror-guard-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('writes and creates parent directories for an address inside the root', () => {
    const target = path.join(root, 'assistant', 'nested', 'key.json');
    expect(writeSkillStoreMirrorFile(root, target, { key: 'key' })).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ key: 'key' });
  });

  it('refuses an address that resolves outside the root', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-mirror-escape-'));
    try {
      const target = path.join(outside, 'escape.json');
      expect(writeSkillStoreMirrorFile(root, target, { key: 'escape' })).toBe(false);
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a traversal-shaped address even when spelled inside the root', () => {
    const target = path.join(root, '..', path.basename(root), 'assistant', 'k.json');
    // path.resolve collapses the '..' — this one stays inside and must write.
    expect(writeSkillStoreMirrorFile(root, target, {})).toBe(true);
    const escapeTarget = path.join(root, '..', 'mirror-escape-target.json');
    expect(writeSkillStoreMirrorFile(root, escapeTarget, {})).toBe(false);
    expect(fs.existsSync(path.resolve(escapeTarget))).toBe(false);
  });
});
