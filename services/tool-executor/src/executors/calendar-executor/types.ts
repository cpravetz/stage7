export type CalendarAction = 'create' | 'update' | 'list' | 'delete' | 'check_availability' | 'export';

export interface CalendarAttendee {
  email: string;
  name?: string;
}

export interface CalendarEvent {
  uid: string;
  summary: string;
  description?: string;
  location?: string;
  start: string;
  end: string;
  attendees: CalendarAttendee[];
  createdAt?: string;
  lastModified?: string;
}

export interface BusyInterval {
  attendee?: string;
  start: string;
  end: string;
}

export interface CalendarOptions {
  action: CalendarAction;
  /** File name (relative to the base dir) or an absolute path. Defaults to 'default.ics'. */
  calendarPath?: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: string;
  end?: string;
  durationMinutes?: number;
  attendees?: CalendarAttendee[];
  uid?: string;
  /** Range filters for `list`. */
  rangeStart?: string;
  rangeEnd?: string;
  /** Working window and busy intervals for `check_availability`. */
  windowStart?: string;
  windowEnd?: string;
  slotMinutes?: number;
  busy?: BusyInterval[];
}

export interface AvailabilitySlot {
  start: string;
  end: string;
  free: boolean;
  busyWith: string[];
}

export interface AvailabilityResult {
  windowStart: string;
  windowEnd: string;
  slotMinutes: number;
  slots: AvailabilitySlot[];
  freeSlotCount: number;
}

export interface CalendarResult {
  success: boolean;
  event?: CalendarEvent;
  events?: CalendarEvent[];
  availability?: AvailabilityResult;
  ics?: string;
  error?: string;
}

export class CalendarError extends Error {}
