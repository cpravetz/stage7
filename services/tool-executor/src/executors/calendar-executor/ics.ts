import { CalendarAttendee, CalendarError, CalendarEvent } from './types';
import { dtstampDate, fromIcsUtc, toIcsUtc } from './dates';
import { calendarEnvelope, escapeText, foldDocument, unfoldLines, unescapeText } from './rfc5545';

// ---------------------------------------------------------------------------
// Serialisation / parsing
// ---------------------------------------------------------------------------

function paramValue(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const trimmed = name.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function formatAttendee(attendee: CalendarAttendee): string {
  const email = attendee.email.trim();
  // Limit length to prevent ReDoS on crafted input
  if (email.length > 320) {
    throw new CalendarError(`Invalid attendee email address: too long`);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new CalendarError(`Invalid attendee email address: '${attendee.email}'`);
  }
  if (attendee.name && attendee.name.trim() !== '') {
    const name = attendee.name.replace(/[";:,]/g, '');
    return `ATTENDEE;CN=${name}:mailto:${email}`;
  }
  return `ATTENDEE:mailto:${email}`;
}

function parseAttendee(line: string): CalendarAttendee | null {
  const colonIndex = line.indexOf(':');
  if (colonIndex === -1) return null;
  const left = line.slice('ATTENDEE'.length, colonIndex);
  const value = line.slice(colonIndex + 1);
  const email = value.replace(/^mailto:/i, '').trim();
  if (!email) return null;
  const cnMatch = /;\s*CN=("(?:[^"]*)"|[^;:]*)/i.exec(left);
  const name = cnMatch ? unescapeText(paramValue(cnMatch[1]) ?? '') : undefined;
  return name ? { email, name } : { email };
}

function eventToLines(event: CalendarEvent, dtstamp: string): string[] {
  const lines: string[] = ['BEGIN:VEVENT'];
  lines.push(`UID:${event.uid}`);
  lines.push(`DTSTAMP:${toIcsUtc(dtstampDate(dtstamp))}`);
  lines.push(`DTSTART:${toIcsUtc(new Date(event.start))}`);
  lines.push(`DTEND:${toIcsUtc(new Date(event.end))}`);
  lines.push(`SUMMARY:${escapeText(event.summary)}`);
  if (event.description) {
    lines.push(`DESCRIPTION:${escapeText(event.description)}`);
  }
  if (event.location) {
    lines.push(`LOCATION:${escapeText(event.location)}`);
  }
  if (event.createdAt) {
    lines.push(`CREATED:${toIcsUtc(new Date(event.createdAt))}`);
  }
  if (event.lastModified) {
    lines.push(`LAST-MODIFIED:${toIcsUtc(new Date(event.lastModified))}`);
  }
  for (const attendee of event.attendees) {
    lines.push(formatAttendee(attendee));
  }
  lines.push('END:VEVENT');
  return lines;
}

function parseEventBlock(lines: string[]): CalendarEvent | null {
  const get = (name: string): string | undefined => {
    for (const line of lines) {
      if (line.toUpperCase().startsWith(`${name}:`) || line.toUpperCase().startsWith(`${name};`)) {
        return line.slice(line.indexOf(':') + 1);
      }
    }
    return undefined;
  };

  const uid = get('UID');
  const summaryRaw = get('SUMMARY');
  const startRaw = get('DTSTART');
  if (!uid || !summaryRaw || !startRaw) return null;

  const start = fromIcsUtc(startRaw);
  if (!start) return null;
  const endRaw = get('DTEND');
  const end = endRaw ? fromIcsUtc(endRaw) : null;
  const durationRaw = get('DURATION');
  const finalEnd = end ?? (durationRaw ? new Date(start.getTime()) : new Date(start.getTime() + 3600000));

  const attendees: CalendarAttendee[] = [];
  for (const line of lines) {
    if (line.toUpperCase().startsWith('ATTENDEE')) {
      const attendee = parseAttendee(line);
      if (attendee) attendees.push(attendee);
    }
  }

  const event: CalendarEvent = {
    uid: unescapeText(uid),
    summary: unescapeText(summaryRaw),
    start: start.toISOString(),
    end: finalEnd.toISOString(),
    attendees,
  };
  const description = get('DESCRIPTION');
  if (description) event.description = unescapeText(description);
  const location = get('LOCATION');
  if (location) event.location = unescapeText(location);
  const created = get('CREATED');
  if (created) {
    const d = fromIcsUtc(created);
    if (d) event.createdAt = d.toISOString();
  }
  const modified = get('LAST-MODIFIED');
  if (modified) {
    const d = fromIcsUtc(modified);
    if (d) event.lastModified = d.toISOString();
  }
  return event;
}

/** Parses an entire .ics document into VEVENT blocks. */
export function parseIcs(text: string): CalendarEvent[] {
  const lines = unfoldLines(text);
  const events: CalendarEvent[] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      current = [];
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (current) {
        const event = parseEventBlock(current);
        if (event) events.push(event);
      }
      current = null;
      continue;
    }
    if (current) current.push(line);
  }
  return events;
}

export function serializeCalendar(events: CalendarEvent[]): string {
  const now = new Date();
  const blocks = events.map((event) => eventToLines(event, now.toISOString()));
  return foldDocument(calendarEnvelope(blocks));
}
