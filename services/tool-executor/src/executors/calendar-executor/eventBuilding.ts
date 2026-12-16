import crypto from 'crypto';
import { CalendarError, CalendarEvent, CalendarOptions } from './types';
import { parseDateInput } from './dates';

function resolveSummary(options: CalendarOptions, existing?: CalendarEvent): string {
  const summary = (options.summary ?? existing?.summary ?? '').trim();
  if (!summary) {
    throw new CalendarError('summary is required and must be a non-empty string');
  }
  return summary;
}

function resolveStart(options: CalendarOptions, existing?: CalendarEvent): Date {
  const startSource = options.start ?? existing?.start;
  if (!startSource) {
    throw new CalendarError('start is required and must be an ISO 8601 date string');
  }
  return parseDateInput(startSource, 'start');
}

function resolveEnd(options: CalendarOptions, existing: CalendarEvent | undefined, start: Date): Date {
  const durationMinutes = options.durationMinutes;
  if (durationMinutes !== undefined && (!Number.isFinite(durationMinutes) || durationMinutes <= 0)) {
    throw new CalendarError('durationMinutes must be a positive number');
  }
  let end: Date;
  if (options.end !== undefined) {
    end = parseDateInput(options.end, 'end');
  } else if (durationMinutes !== undefined) {
    end = new Date(start.getTime() + durationMinutes * 60000);
  } else if (existing?.end) {
    end = new Date(existing.end);
  } else {
    end = new Date(start.getTime() + 3600000);
  }
  if (end.getTime() <= start.getTime()) {
    throw new CalendarError('end must be strictly after start');
  }
  return end;
}

function resolveAttendees(options: CalendarOptions, existing?: CalendarEvent): CalendarEvent['attendees'] {
  const attendees = options.attendees ?? existing?.attendees ?? [];
  if (!Array.isArray(attendees)) {
    throw new CalendarError('attendees must be an array of { email, name? } objects');
  }
  for (const attendee of attendees) {
    if (!attendee || typeof attendee.email !== 'string' || attendee.email.trim() === '') {
      throw new CalendarError('Each attendee requires an email address');
    }
  }
  return attendees;
}

export function buildEvent(options: CalendarOptions, existing?: CalendarEvent): CalendarEvent {
  const summary = resolveSummary(options, existing);
  const start = resolveStart(options, existing);
  const end = resolveEnd(options, existing, start);
  const attendees = resolveAttendees(options, existing);

  const now = new Date().toISOString();
  const event: CalendarEvent = {
    uid: existing?.uid || options.uid?.trim() || `${crypto.randomUUID()}@stage7-calendar`,
    summary,
    start: start.toISOString(),
    end: end.toISOString(),
    attendees,
    createdAt: existing?.createdAt || now,
    lastModified: now,
  };
  const description = options.description ?? existing?.description;
  if (description) event.description = description;
  const location = options.location ?? existing?.location;
  if (location) event.location = location;
  return event;
}
