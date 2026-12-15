import { TriggerScheduler, type MissionScheduleDispatch } from '../src/services/TriggerScheduler';
import { createInMemoryTriggerRecordStore, type TriggerRecordStore } from '../src/services/TriggerRecordStore';
import { buildScheduledTriggers, dueTriggers, isDue, scheduleStatus } from '../src/adk/trigger-schedule';
import { createDynamicTriggerRecord, type DynamicTriggerRecord } from '../src/adk/triggers';
import type { AssistantWorkflow } from '../src/adk/workflow-common';
import type { SkillTrigger, Tool, ToolExecution } from '../src/types';
import { ConfirmationRequiredError, CredentialRequiredError } from '../src/types';

/**
 * These tests are the reason the scheduler can be trusted to replace the watch
 * loop. The two properties that matter are: a due trigger fires exactly once per
 * period, and a gated Skill stops for a human no matter who started the run.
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

/**
 * Monday 5 October 2026, five minutes after the 09:00 fire every fixture uses.
 *
 * That offset is deliberate. A scheduler that has never fired a trigger only
 * replays one whose time passed inside the catch-up window, so "due" is modelled
 * the way it actually occurs in production: the service coming up shortly after a
 * scheduled time and running the period it missed.
 */
const AT_0905 = new Date(2026, 9, 5, 9, 5, 0, 0);
const LAST_MONDAY = new Date(2026, 8, 28, 9, 5, 0, 0); // Monday 28 September 2026
const NEXT_MONDAY = new Date(2026, 9, 12, 9, 5, 0, 0); // Monday 12 October 2026

type ExecuteFn = (
  tool: Tool,
  input: Record<string, unknown>,
  opts: { assistantId: string; workspaceId?: string; context?: Record<string, unknown> },
) => Promise<ToolExecution | CredentialRequiredError>;

interface Harness {
  scheduler: TriggerScheduler;
  calls: Array<{ toolId: string; input: Record<string, unknown>; assistantId: string; context?: Record<string, unknown> }>;
  missionCalls: MissionScheduleDispatch[];
  store: TriggerRecordStore;
  setTools(tools: Tool[]): void;
  setNow(now: Date): void;
}

function harness(options: {
  tools: Tool[];
  workflows: AssistantWorkflow[];
  execute?: ExecuteFn;
  runMission?: (mission: MissionScheduleDispatch) => Promise<{ workflowId: string }>;
  store?: TriggerRecordStore;
  now?: Date;
} = { tools: [], workflows: [] }): Harness {
  let tools = options.tools;
  let now = options.now ?? AT_0905;
  const calls: Harness['calls'] = [];
  const missionCalls: MissionScheduleDispatch[] = [];
  const store = options.store ?? createInMemoryTriggerRecordStore();

  const scheduler = new TriggerScheduler({
    getTools: () => tools,
    getWorkflows: () => options.workflows,
    store,
    now: () => now,
    execute: async (skill, input, opts) => {
      calls.push({ toolId: skill.id, input, assistantId: opts.assistantId, ...(opts.context ? { context: opts.context } : {}) });
      return options.execute ? options.execute(skill, input, opts) : execution({ toolId: skill.id });
    },
    runMission: async (mission) => {
      missionCalls.push(mission);
      return options.runMission
        ? options.runMission(mission)
        : { workflowId: `mission-${mission.missionId}` };
    },
  });

  return {
    scheduler,
    calls,
    missionCalls,
    store,
    setTools: (next) => {
      tools = next;
    },
    setNow: (next) => {
      now = next;
    },
  };
}


describe('TriggerScheduler adaptations', () => {
  it('dispatches mission schedules through the same tick and persists the occurrence checkpoint', async () => {
    const weekly = tool({ id: 'weekly-report', isSkill: true, triggers: [scheduleTrigger('0 9 * * 1')] });
    const store = createInMemoryTriggerRecordStore();
    const { scheduler, calls, missionCalls } = harness({
      tools: [weekly],
      workflows: [workflow('Event', [weekly])],
      store,
    });

    await scheduler.scheduleMission({
      id: 'mission-schedule-weekly',
      tenantId: 'tenant-1',
      assistantId: 'event',
      prompt: 'Review the weekly metrics',
      cron: '0 9 * * 1',
      metadata: { source: 'test' },
    });
    const results = await scheduler.tick();

    expect(results.map((result) => result.target)).toEqual(['skill', 'mission']);
    expect(calls).toHaveLength(1);
    expect(missionCalls).toHaveLength(1);
    expect(missionCalls[0]).toMatchObject({
      scheduleId: 'mission-schedule-weekly',
      tenantId: 'tenant-1',
      assistantId: 'event',
      prompt: 'Review the weekly metrics',
      scheduledFor: new Date(2026, 9, 5, 9, 0).toISOString(),
      metadata: { source: 'test' },
    });
    expect(missionCalls[0].missionId).toMatch(/^scheduled-[a-f0-9]{32}$/);

    const restarted = harness({
      tools: [weekly],
      workflows: [workflow('Event', [weekly])],
      store,
    }).scheduler;
    await restarted.refresh();
    expect((await restarted.tick()).filter((result) => result.target === 'mission')).toHaveLength(0);
  });

  it('rejects invalid mission crons and requires a durable mission schedule identity', async () => {
    const { scheduler } = harness();
    await expect(scheduler.scheduleMission({
      tenantId: 'tenant-1',
      assistantId: 'event',
      prompt: 'Run a mission',
      cron: 'not cron',
    })).rejects.toThrow('Invalid mission schedule cron');
  });

  it('creates a persisted record that then becomes schedulable', async () => {
    const weekly = tool({ id: 'weekly-report', isSkill: true, triggers: [{ kind: 'user', phrase_examples: ['weekly'] }] });
    const { scheduler, calls, store } = harness({ tools: [weekly], workflows: [workflow('Event', [weekly])] });

    expect(scheduler.list().schedules).toHaveLength(0);

    const record = await scheduler.scheduleSkill({
      skillId: 'weekly-report',
      assistantId: 'event',
      cron: '0 9 * * 1',
      skillInput: { window: '7d' },
      origin: 'chat: "run this every Monday"',
    });

    expect(record.enabled).toBe(true);
    expect(record.confirmBeforeSend).toBe(false);
    expect(await scheduler.listRecords()).toHaveLength(1);

    const results = await scheduler.tick();
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('completed');
    expect(calls[0].input).toEqual({ window: '7d' });
    // The record outlives this scheduler instance.
    expect(await store.get(record.id)).not.toBeNull();
  });

  it('refuses to schedule an unknown Skill', async () => {
    const { scheduler } = harness({ tools: [], workflows: [] });
    await expect(
      scheduler.scheduleSkill({ skillId: 'nope', assistantId: 'event', cron: '0 9 * * 1' }),
    ).rejects.toThrow('Unknown skill: nope');
  });

  it('stops scheduling a paused record and resumes it unchanged', async () => {
    const weekly = tool({ id: 'weekly-report', isSkill: true });
    const { scheduler, setNow, calls } = harness({ tools: [weekly], workflows: [workflow('Event', [weekly])] });

    const record = await scheduler.scheduleSkill({ skillId: 'weekly-report', assistantId: 'event', cron: '0 9 * * 1' });
    await scheduler.tick();
    expect(calls).toHaveLength(1);

    await scheduler.setRecordEnabled(record.id, false);
    setNow(NEXT_MONDAY);
    expect(await scheduler.tick()).toHaveLength(0);

    await scheduler.setRecordEnabled(record.id, true);
    expect(await scheduler.tick()).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it('deletes a record so it stops firing', async () => {
    const weekly = tool({ id: 'weekly-report', isSkill: true });
    const { scheduler } = harness({ tools: [weekly], workflows: [workflow('Event', [weekly])] });

    const record = await scheduler.scheduleSkill({ skillId: 'weekly-report', assistantId: 'event', cron: '0 9 * * 1' });
    expect(await scheduler.deleteRecord(record.id)).toBe(true);
    expect(await scheduler.listRecords()).toHaveLength(0);
    expect(await scheduler.tick()).toHaveLength(0);
    expect(await scheduler.deleteRecord(record.id)).toBe(false);
  });

  it('reports a schedule whose cron cannot be parsed instead of dropping it silently', async () => {
    const weekly = tool({ id: 'weekly-report', isSkill: true, triggers: [scheduleTrigger('soon-ish')] });
    const { scheduler } = harness({ tools: [weekly], workflows: [workflow('Event', [weekly])] });

    const { schedules, issues } = scheduler.list();
    expect(schedules).toHaveLength(0);
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain('cannot be scheduled');
  });
});

describe('TriggerScheduler lifecycle', () => {
  it('does not run two ticks at once', async () => {
    const weekly = tool({ id: 'weekly-report', isSkill: true, triggers: [scheduleTrigger('0 9 * * 1')] });
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;

    const scheduler = new TriggerScheduler({
      getTools: () => [weekly],
      getWorkflows: () => [workflow('Event', [weekly])],
      now: () => AT_0905,
      execute: async () => {
        calls += 1;
        await gate;
        return execution({ toolId: 'weekly-report' });
      },
    });

    const first = scheduler.tick();
    const second = await scheduler.tick();
    expect(second).toHaveLength(0);

    (release as unknown as () => void)();
    expect(await first).toHaveLength(1);
    expect(calls).toBe(1);
  });

  it('keeps a bounded run history for diagnostics', async () => {
    const minutely = tool({ id: 'minutely', isSkill: true, triggers: [scheduleTrigger('* * * * *')] });
    const { scheduler, setNow } = harness({ tools: [minutely], workflows: [workflow('Event', [minutely])] });

    for (let i = 0; i < 210; i += 1) {
      setNow(new Date(AT_0905.getTime() + i * 60_000));
      await scheduler.tick();
    }

    expect(scheduler.recentRuns(1000)).toHaveLength(200);
    expect(scheduler.recentRuns(5)).toHaveLength(5);
  });

  it('starts and stops on demand and reports whether it is running', () => {
    const scheduler = new TriggerScheduler({
      getTools: () => [],
      getWorkflows: () => [],
      execute: async () => execution(),
    });

    expect(scheduler.isRunning()).toBe(false);
    scheduler.start();
    expect(scheduler.isRunning()).toBe(true);
    scheduler.start(); // idempotent
    expect(scheduler.isRunning()).toBe(true);
    scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
    scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
  });
});
