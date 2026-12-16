import fs from 'fs';
import path from 'path';
import { CalendarError, CalendarEvent } from './types';
import { parseIcs, serializeCalendar } from './ics';

export const DEFAULT_CALENDAR_FILE = 'default.ics';

export class CalendarStore {
  private basePath: string;

  constructor(basePath: string) {
    this.basePath = basePath;
  }

  resolveFile(calendarPath?: string): string {
    const requested = (calendarPath && calendarPath.trim()) || DEFAULT_CALENDAR_FILE;
    const resolved = path.isAbsolute(requested)
      ? path.resolve(requested)
      : path.resolve(this.basePath, requested);
    const root = path.resolve(this.basePath);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      throw new CalendarError(
        `calendarPath must stay within the calendar base directory (${root}); received '${requested}'`
      );
    }
    if (!resolved.toLowerCase().endsWith('.ics')) {
      throw new CalendarError(`calendarPath must reference an .ics file, received '${requested}'`);
    }
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    return resolved;
  }

  read(file: string): CalendarEvent[] {
    if (!fs.existsSync(file)) return [];
    const text = fs.readFileSync(file, 'utf-8');
    if (text.trim() === '') return [];
    return parseIcs(text);
  }

  write(file: string, events: CalendarEvent[]): void {
    fs.writeFileSync(file, serializeCalendar(events), 'utf-8');
  }
}
