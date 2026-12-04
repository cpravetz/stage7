import { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } from '../../../adk/code-skill-factory';
import {
  HOTEL_EXTERNAL_OUTPUT_SCHEMA,
  HOTEL_PROPERTY_BASE_INPUT,
} from '../tools/hotel-external-common';

const ROOM_STATUS_INPUT_SCHEMA = createSchemaRecord({
  ...HOTEL_PROPERTY_BASE_INPUT,
  roomId: SchemaProps.reference('hotel-rooms', { description: 'Room identifier' }),
  roomIds: SchemaProps.referenceArray('hotel-rooms', { description: 'Room identifiers for bulk status changes' }),
  status: SchemaProps.select(['available', 'occupied', 'reserved', 'cleaning', 'clean', 'inspected', 'out-of-order'], {
    description: 'Target room status; out-of-order removes the room from sale',
  }),
  notes: SchemaProps.textarea({ description: 'Status change note for the audit trail' }),
  filters: SchemaProps.object({}, { description: 'Room status query filters', additionalProperties: true }),
  data: SchemaProps.object({}, { description: 'Room status-specific data', additionalProperties: true }),
  payload: SchemaProps.object({}, { description: 'Full operation payload for connector-specific fields', additionalProperties: true }),
}, { required: ['propertyId'] });

export const ROOM_STATUS_MANAGER_SKILL = createDeclarativeCodeSkill({
  id: 'hotel-room-status-manager',
  name: 'Room Status & Availability',
  description: 'Update room status and saleable availability, including marking a room occupied on arrival, available on departure, or out of order. Mutating requests require confirmation and default to dry-run.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: ROOM_STATUS_INPUT_SCHEMA,
  outputSchema: HOTEL_EXTERNAL_OUTPUT_SCHEMA,
  confirmBeforeSend: true,
  emitEvent: 'hotel.room_status.updated',
  domainKnowledge: 'Hotel room status and inventory control: arrival and departure sequencing, housekeeping-state gating of saleable inventory, out-of-order rooms, and room-state audit trails.',
  triggers: [
    { kind: 'event', on: 'Guest check-in or check-out', eventId: 'hotel.reservations.updated' },
    { kind: 'user', phrase_examples: ['Mark room 405 occupied', 'Set room 118 to available', 'Take room 210 out of order'] },
  ],
  isSkill: true,
  async handler(input, ctx) {
    // Audit 1 Fix C: on `hotel.reservations.updated` the PMS router's result
    // arrives as `upstreamData` and the previous handler read only flat
    // `input.*` fields — so every event-triggered run fell through to the no-op
    // listing branch and the reservation update was lost. The envelope is the
    // router's result directly, or an executor envelope whose `output` is the
    // result's JSON. The room and its state are read from the router's
    // dispatched request input (`request.input`), or the event payload itself;
    // a check-in with no check-out is an arrival (occupied) and a check-out is
    // a departure (available) — the sequencing this Skill's own description
    // claims.
    const upstream = (function resolveUpstreamEnvelope() {
      let envelope = input && input.upstreamData;
      if (!envelope || typeof envelope !== 'object') return null;
      if (typeof envelope.output === 'string') {
        try { envelope = JSON.parse(envelope.output); } catch { return null; }
      }
      return envelope && typeof envelope === 'object' ? envelope : null;
    })();
    const upstreamData = upstream
      ? (upstream.data && typeof upstream.data === 'object' ? upstream.data : upstream)
      : {};
    // The router's dispatched request input sits inside the result (`data.request.input`);
    // a bare event payload carries the room fields directly.
    const upstreamInput = upstreamData.request && upstreamData.request.input && typeof upstreamData.request.input === 'object'
      ? upstreamData.request.input
      : upstreamData;
    const ROOM_STATUSES = ['available', 'occupied', 'reserved', 'cleaning', 'clean', 'inspected', 'out-of-order'];
    const roomId = input.roomId || upstreamInput.roomId || null;
    let status = input.status || null;
    if (!status) {
      const declared = String(upstreamInput.status || upstreamInput.roomStatus || '');
      if (ROOM_STATUSES.includes(declared)) status = declared;
      else if (upstreamInput.checkIn && !upstreamInput.checkOut) status = 'occupied';
      else if (upstreamInput.checkOut) status = 'available';
    }

    const roomStatuses = ctx.store.load('room_statuses');
    if (roomId && status) {
      const idx = roomStatuses.findIndex((r: any) => r.roomId === roomId);
      const updatedRecord = {
        roomId: roomId,
        status: status,
        notes: input.notes || '',
        updatedAt: new Date().toISOString(),
      };
      if (idx >= 0) {
        roomStatuses[idx] = updatedRecord;
      } else {
        roomStatuses.push(updatedRecord);
      }
      ctx.store.save('room_statuses', roomStatuses);
      return {
        success: true,
        data: { room: updatedRecord },
        present: [
          ctx.render.text('room-status-update', 'Room Status Updated', `Room ${roomId} is now ${status}.`),
        ],
      };
    }
    return {
      success: true,
      data: { roomStatuses },
      present: [
        ctx.render.text('room-status-list', 'Room Statuses', `Tracked room statuses count: ${roomStatuses.length}`),
      ],
    };
  },
});
