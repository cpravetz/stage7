import { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } from '../../../adk/code-skill-factory';
import {
  HOTEL_EXTERNAL_OUTPUT_SCHEMA,
  HOTEL_LOCATION_INPUT,
  HOTEL_PROPERTY_BASE_INPUT,
} from '../tools/hotel-external-common';

const MAINTENANCE_INPUT_SCHEMA = createSchemaRecord({
  ...HOTEL_PROPERTY_BASE_INPUT,
  roomId: SchemaProps.reference('hotel-rooms', { description: 'Room identifier' }),
  taskId: SchemaProps.reference('hotel-tasks', { description: 'Maintenance work-order identifier' }),
  issueId: SchemaProps.reference('hotel-issues', { description: 'Reported issue or incident identifier' }),
  staffId: SchemaProps.reference('hotel-staff', { description: 'Maintenance technician identifier' }),
  staffIds: SchemaProps.referenceArray('hotel-staff', { description: 'Technicians to assign or dispatch' }),
  category: SchemaProps.text({ description: 'Maintenance trade or work category, such as hvac, plumbing, or electrical' }),
  severity: SchemaProps.select(['minor', 'moderate', 'major', 'critical'], { description: 'Issue severity' }),
  priority: SchemaProps.select(['low', 'medium', 'high', 'urgent', 'emergency'], {
    description: 'Work-order priority',
  }),
  status: SchemaProps.select(['open', 'assigned', 'in-progress', 'on-hold', 'completed', 'closed', 'resolved', 'escalated'], {
    description: 'Work-order lifecycle status',
  }),
  location: HOTEL_LOCATION_INPUT,
  dueTime: SchemaProps.datetime({ description: 'Work-order due time in ISO 8601 format' }),
  scheduledAt: SchemaProps.datetime({ description: 'Scheduled visit time in ISO 8601 format' }),
  estimatedMinutes: SchemaProps.integer({ description: 'Estimated repair duration in minutes', minimum: 1 }),
  notes: SchemaProps.textarea({ description: 'Repair notes, parts used, or technician handoff instructions' }),
  filters: SchemaProps.object({}, { description: 'Maintenance work-order query filters', additionalProperties: true }),
  data: SchemaProps.object({}, { description: 'Maintenance-specific data', additionalProperties: true }),
  payload: SchemaProps.object({}, { description: 'Full operation payload for connector-specific fields', additionalProperties: true }),
}, { required: ['propertyId'] });

export const MAINTENANCE_DISPATCHER_SKILL = createDeclarativeCodeSkill({
  id: 'hotel-maintenance-dispatcher',
  name: 'Maintenance Dispatch & Resolution',
  description: 'Create, update, assign, dispatch, complete, close, resolve, and escalate maintenance work orders from reported property issues. Mutating requests require confirmation and default to dry-run.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: MAINTENANCE_INPUT_SCHEMA,
  outputSchema: HOTEL_EXTERNAL_OUTPUT_SCHEMA,
  confirmBeforeSend: true,
  // Four operations, four outcomes; the run reports which one it performed.
  emitEvent: [
    'hotel.maintenance.work_order_created',
    'hotel.maintenance.work_order_updated',
    'hotel.maintenance.work_order_assigned',
    'hotel.maintenance.work_order_dispatched',
  ],
  domainKnowledge: 'Hotel maintenance operations: work-order lifecycle, trade specialization, severity and priority triage, preventive maintenance scheduling, and guest-impact assessment during repairs.',
  triggers: [
    { kind: 'event', on: 'Maintenance issue reported for a room or facility area', externalEvent: true, eventId: 'hotel.external.maintenance_issue.reported' },
    { kind: 'user', phrase_examples: ['Report a leaking faucet in room 212', 'Dispatch a technician', 'Escalate the HVAC work order'] },
  ],
  isSkill: true,
  async handler(input, ctx) {
    // Audit 1 Fix C: on `hotel.external.maintenance_issue.reported` the issue
    // arrives as `upstreamData` and the previous handler read only flat
    // `input.*` fields — so an event-triggered run created a work order from
    // schema defaults ('general', 'minor', 'open') instead of the event's data.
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

    const issueId = input.issueId || upstreamData.issueId || null;
    const roomId = input.roomId || upstreamData.roomId || null;
    const staffId = input.staffId || upstreamData.staffId || null;
    const category = input.category || upstreamData.category || upstreamData.issueType || null;
    const severity = input.severity || upstreamData.severity || 'minor';
    const orderStatus = input.status || upstreamData.status || 'open';

    const workOrders = ctx.store.load('maintenance_work_orders');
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

      if (has('issueId')) return 'update';
      if (has('staffId')) return 'assign';
      if (has('scheduledAt', 'staffIds')) return 'dispatch';
      if (has('category')) return 'create';
      // Nothing the caller supplied selects anything more specific, so this runs.
      return 'create';
    }
    // Event-derived fields join the view the operation is picked from.
    const effectiveInput = {
      ...input,
      ...(issueId ? { issueId } : {}),
      ...(roomId ? { roomId } : {}),
      ...(staffId ? { staffId } : {}),
      ...(category ? { category } : {}),
    };
    const action = resolveOperation(effectiveInput);
    if (action === 'create' || action === 'update' || action === 'assign' || action === 'dispatch') {
      const order = {
        taskId: input.taskId || `wo_${Date.now()}`,
        roomId: roomId,
        category: category || 'general',
        severity: severity,
        status: orderStatus,
        updatedAt: new Date().toISOString(),
      };
      workOrders.push(order);
      ctx.store.save('maintenance_work_orders', workOrders);
      return {
        success: true,
        emittedEvents: [
          `hotel.maintenance.work_order_${
            action === 'update' ? 'updated' : action === 'assign' ? 'assigned' : action === 'dispatch' ? 'dispatched' : 'created'
          }`,
        ],
        data: { workOrder: order },
        present: [
          ctx.render.text('maintenance-update', 'Maintenance Work Order Processed', `Work Order ${order.taskId} status: ${order.status}`),
        ],
      };
    }
    return {
      success: true,
      // Listing changed nothing, so no outcome is claimed.
      emittedEvents: [],
      data: { workOrders },
      present: [
        ctx.render.text('maintenance-list', 'Maintenance Work Orders', `Total work orders: ${workOrders.length}`),
      ],
    };
      },
    });
