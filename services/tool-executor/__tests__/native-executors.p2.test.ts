import fs from 'fs';
import os from 'os';
import path from 'path';
import { MathExecutor, MathResult } from '../src/executors/MathExecutor';
import { DataAnalysisExecutor, DataAnalysisResult } from '../src/executors/DataAnalysisExecutor';
import { CalendarExecutor, CalendarResult } from '../src/executors/CalendarExecutor';
import { WeatherExecutor, WeatherResult } from '../src/executors/WeatherExecutor';
import { ApiClientExecutor, ApiClientResult } from '../src/executors/ApiClientExecutor';
import { ToolCredentials } from '../src/services/CredentialProvider';

const NO_CREDS: ToolCredentials = {};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// ---------------------------------------------------------------------------
// MathExecutor
// ---------------------------------------------------------------------------

describe('CalendarExecutor', () => {
  let baseDir: string;
  let executor: CalendarExecutor;

  beforeAll(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-cal-test-'));
    process.env.CALENDAR_BASE_PATH = baseDir;
    executor = new CalendarExecutor();
  });

  afterAll(() => {
    delete process.env.CALENDAR_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('creates an event and lists it back', async () => {
    const created: CalendarResult = await executor.execute(
      {
        action: 'create',
        calendarPath: 'roundtrip.ics',
        summary: 'Design review',
        start: '2026-03-02T09:00:00Z',
        durationMinutes: 60,
        location: 'Room A',
        attendees: [{ email: 'ada@example.com', name: 'Ada' }],
      },
      NO_CREDS
    );
    expect(created.success).toBe(true);
    expect(created.event).toBeDefined();
    expect(created.event!.uid).toBeTruthy();
    expect(created.event!.end).toBe('2026-03-02T10:00:00.000Z');

    const listed = await executor.execute({ action: 'list', calendarPath: 'roundtrip.ics' }, NO_CREDS);
    expect(listed.success).toBe(true);
    expect(listed.events).toHaveLength(1);
    expect(listed.events![0].summary).toBe('Design review');
    expect(listed.events![0].location).toBe('Room A');
    expect(listed.events![0].attendees).toEqual([{ email: 'ada@example.com', name: 'Ada' }]);
    expect(listed.ics).toContain('BEGIN:VCALENDAR');
    expect(listed.ics).toContain('END:VCALENDAR');
    expect(listed.ics).toContain('BEGIN:VEVENT');
    expect(listed.ics).toContain('VERSION:2.0');
    expect(listed.ics).toContain('DTSTART:20260302T090000Z');
    expect(listed.ics).toContain('DTEND:20260302T100000Z');
    expect(listed.ics).toContain('ATTENDEE;CN=Ada:mailto:ada@example.com');
  });

  it('escapes commas, semicolons and backslashes in text values', async () => {
    const summary = 'Budget; Review, Q1 (draft) \\ final';
    const created = await executor.execute(
      {
        action: 'create',
        calendarPath: 'escape.ics',
        summary,
        start: '2026-03-03T10:00:00Z',
        end: '2026-03-03T11:00:00Z',
      },
      NO_CREDS
    );
    expect(created.success).toBe(true);

    const exported = await executor.execute({ action: 'export', calendarPath: 'escape.ics' }, NO_CREDS);
    expect(exported.success).toBe(true);
    expect(exported.ics).toContain('SUMMARY:Budget\\; Review\\, Q1 (draft) \\\\ final');

    const listed = await executor.execute({ action: 'list', calendarPath: 'escape.ics' }, NO_CREDS);
    expect(listed.events![0].summary).toBe(summary);
  });

  it('folds long lines at 75 octets and round-trips them', async () => {
    const description = 'A'.repeat(60) + ' ' + 'B'.repeat(80) + ' ' + 'C'.repeat(40);
    const created = await executor.execute(
      {
        action: 'create',
        calendarPath: 'fold.ics',
        summary: 'Folding test',
        start: '2026-03-04T10:00:00Z',
        end: '2026-03-04T11:00:00Z',
        description,
      },
      NO_CREDS
    );
    expect(created.success).toBe(true);

    const exported = await executor.execute({ action: 'export', calendarPath: 'fold.ics' }, NO_CREDS);
    expect(exported.success).toBe(true);

    const physicalLines = exported.ics!.split('\r\n');
    for (const line of physicalLines) {
      if (line === '') continue;
      expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(75);
    }
    expect(physicalLines.filter((l) => l.startsWith(' ')).length).toBeGreaterThan(0);

    const listed = await executor.execute({ action: 'list', calendarPath: 'fold.ics' }, NO_CREDS);
    expect(listed.events![0].description).toBe(description);
  });

  it('updates and then deletes an event', async () => {
    const created = await executor.execute(
      {
        action: 'create',
        calendarPath: 'mutate.ics',
        summary: 'Original',
        start: '2026-03-05T08:00:00Z',
        end: '2026-03-05T09:00:00Z',
      },
      NO_CREDS
    );
    const uid = created.event!.uid;

    const updated = await executor.execute(
      { action: 'update', calendarPath: 'mutate.ics', uid, summary: 'Renamed', location: 'Room B' },
      NO_CREDS
    );
    expect(updated.success).toBe(true);
    expect(updated.event!.summary).toBe('Renamed');
    expect(updated.event!.location).toBe('Room B');
    expect(updated.event!.start).toBe('2026-03-05T08:00:00.000Z');

    const afterUpdate = await executor.execute({ action: 'list', calendarPath: 'mutate.ics' }, NO_CREDS);
    expect(afterUpdate.events![0].summary).toBe('Renamed');

    const deleted = await executor.execute({ action: 'delete', calendarPath: 'mutate.ics', uid }, NO_CREDS);
    expect(deleted.success).toBe(true);
    expect(deleted.event!.uid).toBe(uid);

    const afterDelete = await executor.execute({ action: 'list', calendarPath: 'mutate.ics' }, NO_CREDS);
    expect(afterDelete.events).toHaveLength(0);

    const deleteAgain = await executor.execute({ action: 'delete', calendarPath: 'mutate.ics', uid }, NO_CREDS);
    expect(deleteAgain.success).toBe(false);
    expect(deleteAgain.error).toContain('No event with uid');
  });

  it('filters list results by a date range', async () => {
    await executor.execute(
      { action: 'create', calendarPath: 'range.ics', summary: 'Jan', start: '2026-01-10T09:00:00Z', durationMinutes: 60 },
      NO_CREDS
    );
    await executor.execute(
      { action: 'create', calendarPath: 'range.ics', summary: 'Feb', start: '2026-02-10T09:00:00Z', durationMinutes: 60 },
      NO_CREDS
    );
    const filtered = await executor.execute(
      { action: 'list', calendarPath: 'range.ics', rangeStart: '2026-02-01T00:00:00Z' },
      NO_CREDS
    );
    expect(filtered.events).toHaveLength(1);
    expect(filtered.events![0].summary).toBe('Feb');
  });

  it('computes free/busy slots', async () => {
    const result = await executor.execute(
      {
        action: 'check_availability',
        windowStart: '2026-03-06T09:00:00Z',
        windowEnd: '2026-03-06T11:00:00Z',
        slotMinutes: 30,
        busy: [{ attendee: 'ada@example.com', start: '2026-03-06T09:30:00Z', end: '2026-03-06T10:30:00Z' }],
      },
      NO_CREDS
    );
    expect(result.success).toBe(true);
    const availability = result.availability!;
    expect(availability.slots).toHaveLength(4);
    expect(availability.slots.map((s) => s.free)).toEqual([true, false, false, true]);
    expect(availability.slots[1].busyWith).toEqual(['ada@example.com']);
    expect(availability.freeSlotCount).toBe(2);
  });

  it('validates input', async () => {
    expect((await executor.execute({ action: 'create', calendarPath: 'x.ics', start: '2026-01-01T00:00:00Z' }, NO_CREDS)).success).toBe(false);
    expect((await executor.execute({ action: 'create', calendarPath: 'x.ics', summary: 's' }, NO_CREDS)).success).toBe(false);
    expect((await executor.execute({ action: 'create', calendarPath: 'x.ics', summary: 's', start: 'not-a-date' }, NO_CREDS)).success).toBe(false);
    expect((await executor.execute({ action: 'create', calendarPath: 'x.ics', summary: 's', start: '2026-01-01T10:00:00Z', end: '2026-01-01T09:00:00Z' }, NO_CREDS)).success).toBe(false);
    expect((await executor.execute({ action: 'create', calendarPath: '../escape.ics', summary: 's', start: '2026-01-01T09:00:00Z' }, NO_CREDS)).success).toBe(false);
    expect((await executor.execute({ action: 'delete', calendarPath: 'x.ics' }, NO_CREDS)).success).toBe(false);
    expect((await executor.execute({ action: 'nope' as never }, NO_CREDS)).success).toBe(false);
    expect((await executor.execute({ action: 'update', calendarPath: 'x.ics' }, NO_CREDS)).success).toBe(false);
  });
});
