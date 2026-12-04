import { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } from '../../../adk/code-skill-factory';
import {
  HOTEL_EXTERNAL_OUTPUT_SCHEMA,
  HOTEL_LOCATION_INPUT,
  HOTEL_PROPERTY_BASE_INPUT,
} from '../tools/hotel-external-common';

const HOUSEKEEPING_INPUT_SCHEMA = createSchemaRecord({
  ...HOTEL_PROPERTY_BASE_INPUT,
  roomId: SchemaProps.reference('hotel-rooms', { description: 'Room identifier' }),
  roomIds: SchemaProps.referenceArray('hotel-rooms', { description: 'Room identifiers for bulk housekeeping rounds' }),
  staffId: SchemaProps.reference('hotel-staff', { description: 'Housekeeping attendant identifier' }),
  staffIds: SchemaProps.referenceArray('hotel-staff', { description: 'Housekeeping attendants to assign or dispatch' }),
  taskId: SchemaProps.reference('hotel-tasks', { description: 'Housekeeping task identifier' }),
  housekeepingStatus: SchemaProps.select(['dirty', 'clean', 'inspected', 'out-of-service'], {
    description: 'Housekeeping cleanliness state for the room',
  }),
  priority: SchemaProps.select(['low', 'medium', 'high', 'urgent'], {
    description: 'Housekeeping task priority',
  }),
  location: HOTEL_LOCATION_INPUT,
  dueTime: SchemaProps.datetime({ description: 'Housekeeping due time in ISO 8601 format' }),
  scheduledAt: SchemaProps.datetime({ description: 'Scheduled start time in ISO 8601 format' }),
  estimatedMinutes: SchemaProps.integer({ description: 'Estimated task duration in minutes', minimum: 1 }),
  notes: SchemaProps.textarea({ description: 'Housekeeping notes or attendant handoff instructions' }),
  filters: SchemaProps.object({}, { description: 'Housekeeping query filters', additionalProperties: true }),
  data: SchemaProps.object({}, { description: 'Housekeeping-specific data', additionalProperties: true }),
  payload: SchemaProps.object({}, { description: 'Full operation payload for connector-specific fields', additionalProperties: true }),
}, { required: ['propertyId'] });

export const HOUSEKEEPING_MANAGER_SKILL = createDeclarativeCodeSkill({
  id: 'hotel-housekeeping-manager',
  name: 'Housekeeping & Room Turnover',
  description: 'Create, update, assign, dispatch, and complete housekeeping tasks and room turnover work. Mutating requests require confirmation and default to dry-run.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: HOUSEKEEPING_INPUT_SCHEMA,
  outputSchema: HOTEL_EXTERNAL_OUTPUT_SCHEMA,
  confirmBeforeSend: true,
  // Four operations, four outcomes. Declared as the set this Skill is capable of;
  // the run returns `emittedEvents` naming the one it performed, so a create never
  // announces a dispatch.
  emitEvent: [
    'hotel.housekeeping.task_created',
    'hotel.housekeeping.task_updated',
    'hotel.housekeeping.task_assigned',
    'hotel.housekeeping.work_dispatched',
  ],
  domainKnowledge: 'Hotel housekeeping operations: room turnover sequencing, attendant assignment, cleanliness states, inspection standards, and staffing workload balance.',
  triggers: [
    { kind: 'event', on: 'Room status change requiring housekeeping turnover', eventId: 'hotel.room_status.updated' },
    { kind: 'schedule', cadence: 'daily' },
    { kind: 'user', phrase_examples: ['Assign a housekeeper to room 204', 'Mark room 301 as cleaned', 'Dispatch the morning housekeeping round'] },
  ],
  isSkill: true,
  async handler(input, ctx) {
    // Audit 1 Fix C: on `hotel.room_status.updated` the room-status manager's
    // result arrives as `upstreamData` (`data.room`), and on external events the
    // payload itself carries the task fields. The previous handler read only
    // flat `input.*` fields, so an event-triggered run created a task from
    // schema defaults ('dirty', 'medium') instead of the event's data.
    const upstream = (function resolveUpstreamEnvelope() {
      let envelope = input && input.upstreamData;
      if (!envelope || typeof envelope !== 'object') return null;
      if (typeof envelope.output === 'string') {
        try { envelope = JSON.parse(envelope.output); } catch { return null; }
      }
      return envelope && typeof envelope === 'object' ? envelope : null;
    })();
    const upstreamData = upstream
      ? (upstream.data && typeof upstream.data === 'object' ? upstream.data : (upstream.request && upstream.request.input ? upstream.request.input : upstream))
      : {};
    const eventRoom = upstreamData.room && typeof upstreamData.room === 'object' ? upstreamData.room : {};
    const roomId = input.roomId || eventRoom.roomId || upstreamData.roomId || null;
    const roomStatus = String(eventRoom.status || upstreamData.status || '');
    const HOUSEKEEPING_STATUSES = ['dirty', 'clean', 'inspected', 'out-of-service'];
    const housekeepingStatus = input.housekeepingStatus
      || (HOUSEKEEPING_STATUSES.includes(roomStatus) ? roomStatus : null);

    const tasks = ctx.store.load('housekeeping_tasks');
    function resolveOperation(input: Record<string, unknown>): string {
      // v9 §1.1 item 3: no routing enum and no free-text `request` field. The
      // Skill picks the operation from which declared inputs were actually
      // supplied, so what runs is always what the caller asked for. The view
      // below carries the event-derived fields, so an event-fired run routes
      // the same way a manual run with those fields would.
      const has = (...keys: string[]): boolean => keys.some((k) => {
        const v = (input as Record<string, unknown>)[k];
        return v != null && v !== '' && !(Array.isArray(v) && !v.length);
      });

      if (has('taskId')) return 'update';
      if (has('staffId')) return 'assign';
      if (has('roomIds')) return 'dispatch';
      if (has('roomId')) return 'create';
      // Nothing the caller supplied selects anything more specific, so this runs.
      return 'create';
    }
    // Event-derived fields join the view the operation is picked from.
    const effectiveInput = { ...input, ...(roomId ? { roomId } : {}), ...(housekeepingStatus ? { housekeepingStatus } : {}) };
    const action = resolveOperation(effectiveInput);
    if (action === 'create' || action === 'update' || action === 'assign') {
      const newTask = {
        taskId: input.taskId || `task_${Date.now()}`,
        roomId: roomId,
        staffId: input.staffId,
        status: housekeepingStatus || 'dirty',
        priority: input.priority || 'medium',
        updatedAt: new Date().toISOString(),
      };
      tasks.push(newTask);
      ctx.store.save('housekeeping_tasks', tasks);
      return {
        success: true,
        emittedEvents: [`hotel.housekeeping.task_${action === 'update' ? 'updated' : action === 'assign' ? 'assigned' : 'created'}`],
        data: { task: newTask, operation: action, totalTasks: tasks.length },
        present: [
          ctx.render.text('housekeeping-update', 'Housekeeping Task Updated', `Task ${newTask.taskId} for Room ${newTask.roomId || 'N/A'} is now ${newTask.status}.`),
        ],
      };
    }
    return {
      success: true,
      emittedEvents: ['hotel.housekeeping.work_dispatched'],
      data: { tasks, operation: action, totalTasks: tasks.length },
      present: [
        ctx.render.text('housekeeping-list', 'Housekeeping Tasks', `Total active housekeeping tasks: ${tasks.length}`),
      ],
    };
      },
    });
