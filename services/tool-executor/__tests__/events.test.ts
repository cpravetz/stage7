import {
  altersData,
  announcedEventIds,
  buildCompletionEvents,
  completionEventId,
  emittedEventId,
  emittedEventIds,
  isDryRun,
  hasDeclaredEvent,
  subscriberMatches,
} from '../src/adk/events';
import { createInMemoryEventLog } from '../src/services/EventLog';
import { ToolExecutor } from '../src/services/ToolExecutor';
import { declaresEmitEvent } from '../src/adk/validate';
import { RESUME_TEMPLATE_MANAGER, JOB_MARKET_POSITIONING_EVALUATOR } from '../src/assistants/career';
import type { Tool } from '../src/types';

/**
 * The rule under test: every Skill that alters data announces what it did.
 *
 * Before this, `dispatchUpstreamEvents` returned on its first line for every run
 * in the repo, because no Skill declared an event — so these tests exist to fail
 * loudly if emission ever becomes conditional again.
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

const AT = new Date(2026, 9, 5, 9, 0, 0, 0);

describe('completionEventId', () => {
  it('namespaces by assistant and says the run finished', () => {
    expect(completionEventId('event', 'vendor-contract-management')).toBe(
      'event.vendor-contract-management.completed',
    );
  });

  it('normalises the assistant id so casing and spaces cannot fork an event', () => {
    expect(completionEventId('  Event ', 'x')).toBe(completionEventId('event', 'x'));
  });

  it('still produces an id when no assistant is known', () => {
    expect(completionEventId('', 'orphan')).toBe('unassigned.orphan.completed');
  });
});

describe('emittedEventId', () => {
  it('prefers a declared emitEvent over the derived id', () => {
    const declared = tool({ id: 'vendor-contract-management', manifest: { emitEvent: 'vendor.contract.booked' } });
    expect(emittedEventId(declared, 'event')).toBe('vendor.contract.booked');
    expect(hasDeclaredEvent(declared)).toBe(true);
  });

  it('derives an id when nothing is declared', () => {
    const derived = tool({ id: 'vendor-contract-management' });
    expect(emittedEventId(derived, 'event')).toBe('event.vendor-contract-management.completed');
    expect(hasDeclaredEvent(derived)).toBe(false);
  });

  it('ignores a blank declaration rather than emitting an empty event', () => {
    const blank = tool({ id: 'x', manifest: { emitEvent: '   ' } });
    expect(emittedEventId(blank, 'event')).toBe('event.x.completed');
  });

  it('accepts a top-level field for a hand-authored tool', () => {
    const handAuthored = tool({ id: 'x', emitEvent: 'legacy.event' } as Partial<Tool> & { id: string });
    expect(emittedEventId(handAuthored, 'event')).toBe('legacy.event');
  });
});

describe('altersData', () => {
  it('is true for a represent Skill, which acts on external systems', () => {
    expect(altersData(tool({ id: 'x', confirmBeforeSend: true }))).toBe(true);
  });

  it('is false for a read-only Skill even when it calls an external system', () => {
    // The regression this rule exists to prevent: `system` was a proxy for
    // "mutating", and it flagged six read-only analyzers in the shipped
    // catalogue. Calling an analytics endpoint does not change anything.
    expect(altersData(tool({ id: 'x', manifest: { system: 'sendgrid' } }))).toBe(false);
    expect(
      altersData(tool({ id: 'x', manifest: { system: 'content_intelligence', action: 'analyze' } })),
    ).toBe(false);
  });

  it('is false for an advisory or assisting Skill', () => {
    expect(altersData(tool({ id: 'x', }))).toBe(false);
    expect(altersData(tool({ id: 'x', }))).toBe(false);
  });
});

describe('subscriberMatches', () => {
  it('matches an exact id only', () => {
    expect(subscriberMatches('event.x.completed', 'event.x.completed')).toBe(true);
    expect(subscriberMatches('event.x.completed', 'event.x.failed')).toBe(false);
    expect(subscriberMatches('event.x', 'event.x.completed')).toBe(false);
  });

  it('never matches on prose, a missing id, or whitespace', () => {
    expect(subscriberMatches('Completion of skill execution', 'event.x.completed')).toBe(false);
    expect(subscriberMatches(undefined, 'event.x.completed')).toBe(false);
    expect(subscriberMatches('   ', 'event.x.completed')).toBe(false);
  });
});

describe('buildCompletionEvent', () => {
  it('describes the run and carries its output for a downstream Skill', () => {
    const [event] = buildCompletionEvents({
      tool: tool({ id: 'vendor-check', name: 'Vendor Check', confirmBeforeSend: true }),
      assistantId: 'event',
      executionId: 'exec_1',
      workspaceId: 'ws_1',
      data: { checked: 3 },
      emittedAt: AT,
    });

    expect(event).toEqual({
      id: 'event.vendor-check.completed',
      kind: 'derived',
      status: 'completed',
      assistantId: 'event',
      skillId: 'vendor-check',
      skillName: 'Vendor Check',
      executionId: 'exec_1',
      workspaceId: 'ws_1',
      emittedAt: AT.toISOString(),
      data: { checked: 3 },
    });
  });

  it('marks a declared event as declared, so a consumer can tell the two apart', () => {
    const [event] = buildCompletionEvents({
      tool: tool({ id: 'x', manifest: { emitEvent: 'vendor.booked' } }),
      assistantId: 'event',
      emittedAt: AT,
    });
    expect(event.kind).toBe('declared');
    expect(event.id).toBe('vendor.booked');
  });
});

describe('declaresEmitEvent', () => {
  it('reads the source, because the constructed Skill cannot tell a choice from a default', () => {
    expect(declaresEmitEvent("createDeclarativeCodeSkill({ id: 'x', emitEvent: 'a.b' })")).toBe(true);
    expect(declaresEmitEvent("createDeclarativeCodeSkill({ id: 'x' })")).toBe(false);
  });
});

describe('ToolExecutor event emission', () => {
  /**
   * `dispatchUpstreamEvents` is called directly here because it is the point
   * emission happens, and standing up a tool that genuinely executes is the
   * `event-dispatch.test.ts` suite's job — which exercises this same path through
   * a real sandboxed Skill.
   */
  function emitter(log: ReturnType<typeof createInMemoryEventLog>, tools: Tool[] = []) {
    const registry = new Map<string, Tool>(tools.map((entry) => [entry.id, entry]));
    const executor = new ToolExecutor(registry, undefined, log);
    const events = (executor as unknown as {
      events: { dispatchUpstreamEvents: (t: Tool, o: unknown, w?: string, a?: string, e?: string) => void };
    }).events;
    const emit = events.dispatchUpstreamEvents.bind(events);
    // Emission is fire-and-forget, so let the queued append land before asserting.
    return async (target: Tool, output: unknown, workspaceId?: string, assistantId?: string, executionId?: string) => {
      emit(target, output, workspaceId, assistantId, executionId);
      await new Promise((resolve) => setImmediate(resolve));
    };
  }

  it('emits an event for a run that declared none', async () => {
    const log = createInMemoryEventLog();
    const emit = emitter(log);
    const writer = tool({ id: 'silent-writer', confirmBeforeSend: true });

    await emit(writer, { wrote: 1 }, undefined, 'event');

    expect(log.entries).toHaveLength(1);
    expect(log.entries[0]).toMatchObject({
      skillId: 'silent-writer',
      kind: 'derived',
    });
    expect(log.entries[0].id).toBe('event.silent-writer.completed');
  });

  it('emits the declared id when the Skill chose one', async () => {
    const log = createInMemoryEventLog();
    const emit = emitter(log);
    const booker = tool({ id: 'booker', confirmBeforeSend: true, manifest: { emitEvent: 'vendor.contract.booked' } });

    await emit(booker, {}, undefined, 'event');

    expect(log.entries[0]).toMatchObject({ id: 'vendor.contract.booked', kind: 'declared' });
  });

  it('records the execution id and workspace so the log is traceable', async () => {
    const log = createInMemoryEventLog();
    const emit = emitter(log);
    const writer = tool({ id: 'writer', confirmBeforeSend: true });

    await emit(writer, { wrote: 1 }, 'ws_42', 'event', 'exec_42');

    expect(log.entries[0]).toMatchObject({ workspaceId: 'ws_42', executionId: 'exec_42', assistantId: 'event' });
  });
});

describe('OD-24 D3: the resume upload event narrows per run', () => {
  // The Resume & Template Manager declares `career.resume.uploaded`, and its
  // handler reports `emittedEvents` per run: a save that produced a resume
  // record announces the upload, everything else reports an explicitly empty
  // set so it announces only the generic completion event. The narrowing is
  // what keeps the Advisor from firing on reads, gets, deletes and cover-letter
  // saves; these cases run the real shipped manifest, not a fixture.

  const manager = RESUME_TEMPLATE_MANAGER;

  it('announces career.resume.uploaded for a resume-type save', () => {
    const output = { success: true, emittedEvents: ['career.resume.uploaded'], data: { template: { id: 'jane-doe', type: 'resume' } } };
    const { ids, rejected } = announcedEventIds(manager, 'career', output);
    expect(ids).toEqual(['career.resume.uploaded']);
    expect(rejected).toEqual([]);
  });

  it('does not announce the upload event for a cover-letter save', () => {
    const output = { success: true, emittedEvents: [], data: { template: { id: 'cl-1', type: 'cover-letter' } } };
    const { ids, rejected } = announcedEventIds(manager, 'career', output);
    // An explicitly empty reported set means "this run announced no business
    // outcome" — the completion event only.
    expect(ids).toEqual([]);
    expect(rejected).toEqual([]);
  });

  it('does not announce the upload event for a list run', () => {
    const output = { success: true, emittedEvents: [], data: { templates: [], totalTemplates: 0 } };
    const { ids } = announcedEventIds(manager, 'career', output);
    expect(ids).toEqual([]);
  });

  it('builds the declared event, not the completion id, for a resume save', () => {
    const output = { success: true, emittedEvents: ['career.resume.uploaded'], data: { template: { id: 'jane-doe', type: 'resume' } } };
    const events = buildCompletionEvents({
      tool: manager,
      assistantId: 'career',
      data: output,
      emittedAt: AT,
      ids: announcedEventIds(manager, 'career', output).ids,
    });
    expect(events.map((event) => event.id)).toEqual(['career.resume.uploaded']);
    expect(events[0].kind).toBe('declared');
  });

  it('subscribes the Advisor to exactly that id, with no self-subscription', () => {
    const advisor = JOB_MARKET_POSITIONING_EVALUATOR;
    const triggers = advisor.triggers ?? [];
    const eventTrigger = triggers.find((candidate) => candidate.kind === 'event');
    expect(eventTrigger).toMatchObject({ eventSource: 'career', eventId: 'career.resume.uploaded' });
    // The declared producer of the subscribed id is the manager, not the Advisor.
    expect(emittedEventIds(advisor, 'career')).not.toContain('career.resume.uploaded');
  });
});