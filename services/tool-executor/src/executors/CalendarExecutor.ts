export type {
  CalendarAction,
  CalendarAttendee,
  CalendarEvent,
  BusyInterval,
  CalendarOptions,
  AvailabilitySlot,
  AvailabilityResult,
  CalendarResult,
} from './calendar-executor/types';
export { CalendarExecutor } from './calendar-executor/CalendarExecutor';

/**
 * The CalendarExecutor implementation has been split into focused modules
 * under `calendar-executor/`:
 * `types` (public option/result shapes and the internal CalendarError),
 * `dates` (ISO 8601 / ICS UTC date parsing and formatting), `rfc5545`
 * (text escaping, line folding/unfolding and the VCALENDAR envelope),
 * `ics` (VEVENT serialisation and parsing), `storage` (base-path-guarded
 * .ics file resolution and read/write), `eventBuilding` (validated event
 * construction for create/update), `operations` (create/update/delete/
 * list/export against the store), `availability` (check_availability slot
 * computation), and `CalendarExecutor` (the dispatch-facing execute()
 * orchestrator). This file re-exports the same class and names so existing
 * imports are unchanged.
 */
