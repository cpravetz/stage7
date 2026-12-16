import { logger } from '@stage7/shared';
import {
  AvailabilityResult,
  AvailabilitySlot,
  BusyInterval,
  CalendarError,
  CalendarOptions,
  CalendarResult,
} from './types';
import { parseDateInput } from './dates';

interface ParsedBusyInterval {
  attendee: string;
  start: number;
  end: number;
}

function parseBusyIntervals(busy: BusyInterval[] | undefined): ParsedBusyInterval[] {
  return (busy || []).map((interval, index) => {
    const start = parseDateInput(interval.start, `busy[${index}].start`);
    const end = parseDateInput(interval.end, `busy[${index}].end`);
    if (end.getTime() <= start.getTime()) {
      throw new CalendarError(`busy[${index}].end must be strictly after busy[${index}].start`);
    }
    return { attendee: interval.attendee || 'unknown', start: start.getTime(), end: end.getTime() };
  });
}

function computeSlots(
  windowStart: Date,
  windowEnd: Date,
  slotMinutes: number,
  busyIntervals: ParsedBusyInterval[]
): AvailabilitySlot[] {
  const slotMs = slotMinutes * 60000;
  const slots: AvailabilitySlot[] = [];
  for (let t = windowStart.getTime(); t + slotMs <= windowEnd.getTime(); t += slotMs) {
    const slotEnd = t + slotMs;
    const conflicts = busyIntervals.filter((b) => b.start < slotEnd && b.end > t);
    slots.push({
      start: new Date(t).toISOString(),
      end: new Date(slotEnd).toISOString(),
      free: conflicts.length === 0,
      busyWith: [...new Set(conflicts.map((c) => c.attendee))],
    });
  }
  return slots;
}

export function checkAvailability(options: CalendarOptions): CalendarResult {
  const windowStart = parseDateInput(options.windowStart ?? options.start, 'windowStart');
  const windowEnd = parseDateInput(options.windowEnd ?? options.end, 'windowEnd');
  if (windowEnd.getTime() <= windowStart.getTime()) {
    return { success: false, error: 'windowEnd must be strictly after windowStart' };
  }
  const slotMinutes = options.slotMinutes ?? 30;
  if (!Number.isFinite(slotMinutes) || slotMinutes <= 0) {
    return { success: false, error: 'slotMinutes must be a positive number' };
  }

  const busyIntervals = parseBusyIntervals(options.busy);
  const slots = computeSlots(windowStart, windowEnd, slotMinutes, busyIntervals);

  const availability: AvailabilityResult = {
    windowStart: windowStart.toISOString(),
    windowEnd: windowEnd.toISOString(),
    slotMinutes,
    slots,
    freeSlotCount: slots.filter((s) => s.free).length,
  };
  logger.info(
    { action: 'check_availability', slots: slots.length, free: availability.freeSlotCount },
    'Availability computed'
  );
  return { success: true, availability };
}
