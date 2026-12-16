import { logger } from '@stage7/shared';
import { ToolCredentials, CredentialProvider } from '../../services/CredentialProvider';
import { CalendarAction, CalendarOptions, CalendarResult } from './types';
import { CalendarStore } from './storage';
import { createEvent, exportCalendar, listEvents, removeEvent, updateEvent } from './operations';
import { checkAvailability } from './availability';

export class CalendarExecutor {
  private credentialProvider = CredentialProvider;
  private store: CalendarStore;

  constructor() {
    this.store = new CalendarStore(process.env.CALENDAR_BASE_PATH || '/tmp/stage7-calendars');
  }

  async execute(options: CalendarOptions, _credentials: ToolCredentials): Promise<CalendarResult> {
    const action = options.action;
    logger.info({ action }, 'Calendar action started');

    try {
      if (action !== 'check_availability' && action !== 'list' && !this.knownAction(action)) {
        return { success: false, error: `Unsupported calendar action '${String(action)}'` };
      }

      switch (action) {
        case 'create':
          return createEvent(this.store, options);
        case 'update':
          return updateEvent(this.store, options);
        case 'delete':
          return removeEvent(this.store, options);
        case 'list':
          return listEvents(this.store, options);
        case 'check_availability':
          return checkAvailability(options);
        case 'export':
          return exportCalendar(this.store, options);
        default:
          return { success: false, error: `Unsupported calendar action '${String(action)}'` };
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.error({ action, error }, 'Calendar action failed');
      return { success: false, error };
    }
  }

  private knownAction(action: CalendarAction): boolean {
    return ['create', 'update', 'delete', 'list', 'check_availability', 'export'].includes(action);
  }
}
