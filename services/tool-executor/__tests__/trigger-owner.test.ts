import { TriggerScheduler } from '../src/services/TriggerScheduler';
import { createInMemoryTriggerRecordStore, type TriggerRecordStore } from '../src/services/TriggerRecordStore';
import { createInMemoryEventLog } from '../src/services/EventLog';
import { ToolEventDispatcher } from '../src/services/ToolEventDispatcher';
import { createDynamicTriggerRecord, SYSTEM_TRIGGER_OWNER } from '../src/adk/triggers';
import type { AssistantWorkflow } from '../src/adk/workflow-common';
import type { SkillTrigger, Tool, ToolExecution } from '../src/types';

/**
 * OD-25 D1 ownership contract: a trigger record belongs to the user who asked
 * for it, its scheduled and mission runs carry that identity, and anything with
 * no owner — a legacy record or a blueprint nobody requested — lands in the
 * synthetic system bucket instead of leaking into a user's scope.
 */

function tool(overrides: Partial<Tool> & { id: string }): Tool {
  return {
    name: overrides.id,
    description: '',
    type: 'code',
    manifest: {},
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as Tool;
}

function scheduleTrigger(cron: string, defaultInput?: Record<string, unknown>): SkillTrigger {
  return { kind: 'schedule', cron, ...(defaultInput ? { defaultInput } : {}) };
}

function workflow(assistant: string, skills: Tool[]): AssistantWorkflow {
  return { assistant, productObject: 'thing', flow: '', skills };
}

function execution(overrides: Partial<ToolExecution> = {}): ToolExecution {
  return {
    executionId: 'exec_1',
    toolId: 'x',
    input: {},
    status: 'completed',
    startedAt: new Date(0),
    ...overrides,
  } as ToolExecution;
}

/** Monday 5 October 2026: 09:05 is inside the catch-up window after the 09:00 fire. */
const AT_0905 = new Date(2026, 9, 5, 9, 5, 0, 0);

function harness(options: {
  tools?: Tool[];
  workflows?: AssistantWorkflow[];
  store?: TriggerRecordStore;
  now?: Date;
} = {}) {
  const tools = options.tools ?? [];
  const workflows = options.workflows ?? [];
  const store = options.store ?? createInMemoryTriggerRecordStore();
  const calls: Array<{ toolId: string; input: Record<string, unknown>; assistantId: string; context?: Record<string, unknown> }> = [];
  const missionCalls: Array<{ scheduleId: string; userId: string }> = [];
  let now = options.now ?? AT_0905;

  const scheduler = new TriggerScheduler({
    getTools: () => tools,
    getWorkflows: () => workflows,
    store,
    now: () => now,
    execute: async (skill, input, opts) => {
      calls.push({ toolId: skill.id, input, assistantId: opts.assistantId, ...(opts.context ? { context: opts.context } : {}) });
      return execution({ toolId: skill.id });
    },
    runMission: async (mission) => {
      missionCalls.push({ scheduleId: mission.scheduleId, userId: mission.userId });
      return { workflowId: `mission-${mission.missionId}` };
    },
  });

  return { scheduler, calls, missionCalls, store, setNow: (next: Date) => { now = next; } };
}

describe('trigger record ownership', () => {
  it('stamps the creating user on a dynamic trigger record', () => {
    const record = createDynamicTriggerRecord({
      id: 'record-1',
      skillId: 'vendor-check',
      assistantId: 'event',
      kind: { kind: 'schedule', cron: '30 9 * * 1' },
      confirmBeforeSend: false,
      owner: 'user-admin',
      now: AT_0905,
    });
    expect(record.owner).toBe('user-admin');
  });

  it('defaults a record with no creating user to the system bucket', () => {
    const record = createDynamicTriggerRecord({
      id: 'record-1',
      skillId: 'vendor-check',
      assistantId: 'event',
      kind: { kind: 'schedule', cron: '30 9 * * 1' },
      confirmBeforeSend: false,
      now: AT_0905,
    });
    expect(record.owner).toBe(SYSTEM_TRIGGER_OWNER);
  });

  it('persists the owner when a user schedules a skill through the API', async () => {
    const weekly = tool({ id: 'weekly-report', isSkill: true, triggers: [scheduleTrigger('0 9 * * 1')] });
    const { scheduler, store } = harness({ tools: [weekly] });

    await scheduler.scheduleSkill({ skillId: 'weekly-report', assistantId: 'event', cron: '0 9 * * 1', owner: 'user-admin' });

    const saved = await store.list();
    expect(saved).toHaveLength(1);
    expect(saved[0].owner).toBe('user-admin');
  });

  it('persists the owner when a user schedules a mission', async () => {
    const { scheduler, store } = harness();

    await scheduler.scheduleMission({
      tenantId: 'tenant-1',
      assistantId: 'event',
      prompt: 'Draft the vendor report',
      cron: '0 9 * * 1',
      owner: 'user-7',
    });

    const saved = await store.list();
    expect(saved).toHaveLength(1);
    expect(saved[0].owner).toBe('user-7');
  });

  it('fires a dynamic schedule with its record owner as the run user', async () => {
    const weekly = tool({ id: 'weekly-report', isSkill: true, triggers: [scheduleTrigger('0 9 * * 1')] });
    const { scheduler, calls, setNow } = harness({
      tools: [weekly],
      // No workflows: the dynamic record is the only trigger in play, so the
      // blueprint schedule cannot also fire and muddy the call count.
      now: new Date(2026, 9, 5, 8, 0, 0, 0),
    });

    await scheduler.scheduleSkill({ skillId: 'weekly-report', assistantId: 'event', cron: '0 9 * * 1', owner: 'user-admin' });

    // Advance into the catch-up window after the 09:00 fire.
    setNow(AT_0905);

    const results = await scheduler.tick();
    expect(results).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].context).toMatchObject({ triggeredBy: 'schedule', userId: 'user-admin' });
  });

  it('fires a legacy ownerless record as the system user, not a user leak', async () => {
    const weekly = tool({ id: 'weekly-report', isSkill: true, triggers: [scheduleTrigger('0 9 * * 1')] });
    const store = createInMemoryTriggerRecordStore();
    // A record written before the owner field existed: no owner at all.
    const legacy = createDynamicTriggerRecord({
      id: 'legacy-1',
      skillId: 'weekly-report',
      assistantId: 'event',
      kind: { kind: 'schedule', cron: '0 9 * * 1' },
      confirmBeforeSend: false,
      now: new Date(2026, 9, 5, 8, 0, 0, 0),
    });
    delete (legacy as { owner?: string }).owner;
    await store.save(legacy);

    const { scheduler, calls } = harness({
      tools: [weekly],
      store,
    });

    // The scheduler only reads the store on refresh; tick() plans from its
    // in-memory copy, so the pre-seeded record must be pulled in first.
    await scheduler.refresh();
    await scheduler.tick();
    expect(calls).toHaveLength(1);
    expect(calls[0].context).toMatchObject({ userId: SYSTEM_TRIGGER_OWNER });
  });

  it('fires a blueprint schedule as the system user — nobody asked for it', async () => {
    const weekly = tool({ id: 'weekly-report', isSkill: true, triggers: [scheduleTrigger('0 9 * * 1')] });
    const { scheduler, calls } = harness({
      tools: [weekly],
      workflows: [workflow('Event', [weekly])],
    });

    await scheduler.tick();
    expect(calls).toHaveLength(1);
    expect(calls[0].context).toMatchObject({ userId: SYSTEM_TRIGGER_OWNER });
  });

  it('carries the mission schedule owner onto the dispatch', async () => {
    const { scheduler, missionCalls } = harness();

    await scheduler.scheduleMission({
      tenantId: 'tenant-1',
      assistantId: 'event',
      prompt: 'Draft the vendor report',
      cron: '0 9 * * 1',
      owner: 'user-7',
    });
    await scheduler.tick();

    expect(missionCalls).toHaveLength(1);
    expect(missionCalls[0].userId).toBe('user-7');
  });
});

describe('event-fired run ownership', () => {
  it('passes the upstream run user to the nested executor', async () => {
    const nested = jest.fn(async (_toolId: string, _input: Record<string, unknown>): Promise<Record<string, unknown>> => ({ ...execution() }));
    const dispatcher = new ToolEventDispatcher(null, createInMemoryEventLog(), nested);
    const target = tool({
      id: 'downstream-skill',
      isSkill: true,
      triggers: [{ kind: 'event', eventId: 'upstream.done' }],
    });

    await dispatcher.dispatchEventTrigger(target, { ok: true }, undefined, undefined, 'user-9');

    expect(nested).toHaveBeenCalledTimes(1);
    expect(nested.mock.calls[0][0]).toBe('downstream-skill');
    expect(nested.mock.calls[0][1]).toMatchObject({ __stage7User: 'user-9' });
  });

  it('resolves an ownerless event to the system bucket', async () => {
    const nested = jest.fn(async (_toolId: string, _input: Record<string, unknown>): Promise<Record<string, unknown>> => ({ ...execution() }));
    const dispatcher = new ToolEventDispatcher(null, createInMemoryEventLog(), nested);
    const target = tool({
      id: 'downstream-skill',
      isSkill: true,
      triggers: [{ kind: 'event', eventId: 'upstream.done' }],
    });

    await dispatcher.dispatchEventTrigger(target, { ok: true });

    expect(nested.mock.calls[0][1]).toMatchObject({ __stage7User: SYSTEM_TRIGGER_OWNER });
  });
});
