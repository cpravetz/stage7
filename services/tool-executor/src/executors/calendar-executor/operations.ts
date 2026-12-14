import { logger } from '@stage7/shared';
import fs from 'fs';
import { CalendarOptions, CalendarResult } from './types';
import { CalendarStore } from './storage';
import { buildEvent } from './eventBuilding';
import { serializeCalendar } from './ics';
import { calendarEnvelope, foldDocument } from './rfc5545';
import { parseDateInput } from './dates';

export function createEvent(store: CalendarStore, options: CalendarOptions): CalendarResult {
  const file = store.resolveFile(options.calendarPath);
  const event = buildEvent(options);
  const events = store.read(file);
  events.push(event);
  store.write(file, events);
  logger.info({ action: 'create', uid: event.uid, file }, 'Calendar event created');
  return { success: true, event };
}

export function updateEvent(store: CalendarStore, options: CalendarOptions): CalendarResult {
  const file = store.resolveFile(options.calendarPath);
  const events = store.read(file);
  const uid = (options.uid || options.summary || '').trim();
  if (!uid) {
    return { success: false, error: 'uid is required for the update action' };
  }
  const index = events.findIndex((e) => e.uid === uid);
  if (index === -1) {
    return { success: false, error: `No event with uid '${uid}' found in ${file}` };
  }
  const updated = buildEvent(options, events[index]);
  events[index] = updated;
  store.write(file, events);
  logger.info({ action: 'update', uid: updated.uid, file }, 'Calendar event updated');
  return { success: true, event: updated };
}

export function removeEvent(store: CalendarStore, options: CalendarOptions): CalendarResult {
  const file = store.resolveFile(options.calendarPath);
  const events = store.read(file);
  const uid = (options.uid || '').trim();
  if (!uid) {
    return { success: false, error: 'uid is required for the delete action' };
  }
  const index = events.findIndex((e) => e.uid === uid);
  if (index === -1) {
    return { success: false, error: `No event with uid '${uid}' found in ${file}` };
  }
  const [removed] = events.splice(index, 1);
  store.write(file, events);
  logger.info({ action: 'delete', uid: removed.uid, file }, 'Calendar event deleted');
  return { success: true, event: removed };
}

export function listEvents(store: CalendarStore, options: CalendarOptions): CalendarResult {
  const file = store.resolveFile(options.calendarPath);
  if (!fs.existsSync(file)) {
    return { success: true, events: [], ics: '' };
  }
  const events = store.read(file);
  let filtered = events;
  if (options.rangeStart !== undefined) {
    const from = parseDateInput(options.rangeStart, 'rangeStart').getTime();
    filtered = filtered.filter((e) => new Date(e.end).getTime() >= from);
  }
  if (options.rangeEnd !== undefined) {
    const to = parseDateInput(options.rangeEnd, 'rangeEnd').getTime();
    filtered = filtered.filter((e) => new Date(e.start).getTime() <= to);
  }
  filtered = [...filtered].sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());
  logger.info({ action: 'list', file, count: filtered.length }, 'Calendar events listed');
  return { success: true, events: filtered, ics: serializeCalendar(filtered) };
}

export function exportCalendar(store: CalendarStore, options: CalendarOptions): CalendarResult {
  const file = store.resolveFile(options.calendarPath);
  if (!fs.existsSync(file)) {
    return { success: true, ics: foldDocument(calendarEnvelope([])) };
  }
  const events = store.read(file);
  if (options.uid) {
    const uid = options.uid.trim();
    const matches = events.filter((e) => e.uid === uid);
    if (matches.length === 0) {
      return { success: false, error: `No event with uid '${uid}' found in ${file}` };
    }
    const ics = serializeCalendar(matches);
    return { success: true, event: matches[0], ics };
  }
  const ics = serializeCalendar(events);
  logger.info({ action: 'export', file, count: events.length }, 'Calendar exported');
  return { success: true, events, ics };
}
