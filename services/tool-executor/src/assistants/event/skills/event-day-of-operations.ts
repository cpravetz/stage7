import { createExternalActionSkill, SchemaProps } from '../../../adk/code-skill-factory';

const EVENT_EXTERNAL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    system: { type: 'string' },
    action: { type: 'string' },
    request: {
      type: ['object', 'null'],
      properties: {
        input: { type: 'object' },
        endpoint: { type: 'string' },
        method: { type: 'string' },
        headers: { type: 'object' },
      },
    },
    response: {
      type: ['object', 'null'],
      properties: {
        status: { type: 'number' },
        data: { type: ['object', 'string', 'null'] },
      },
    },
    error: { type: ['string', 'null'] },
  },
  required: ['success', 'system', 'action', 'request', 'response', 'error'],
};

const DAY_OF_OPERATIONS = createExternalActionSkill({
  id: 'event-day-of-operations',
  name: 'Day-of Operations',
  description: 'Execute day-of event operations: seating, check-in, real-time monitoring, and issue response. Real-time proxy to event management platforms.',
  system: 'event_operations',
  action: 'execute',
  endpoint: { configKey: 'EVENT_OPERATIONS_ENDPOINT', method: 'POST' },
  auth: {
    type: 'bearer',
    credentialEnvKeyMap: { token: 'EVENT_OPERATIONS_ACCESS_TOKEN' },
  },
  configSchema: {
    type: 'object',
    properties: {
      baseUrl: { type: 'string', description: 'Event operations platform base URL' },
      token: { type: 'string', description: 'Platform bearer token', envVar: 'EVENT_OPERATIONS_ACCESS_TOKEN', configKey: 'event.operations.token' },
      provider: { type: 'string', enum: ['cvent', 'eventbrite', 'bizzabo', 'hopin', 'whova', 'attendify', 'custom'], description: 'Event platform provider' },
      checkInMethods: { type: 'array', items: { type: 'string' }, enum: ['qr-code', 'badge-scan', 'manual', 'facial-recognition', 'rfid'], description: 'Enabled check-in methods' },
      seatingEngine: { type: 'boolean', description: 'Automated seating optimization', default: true },
      realTimeDashboard: { type: 'boolean', description: 'Live operations dashboard', default: true },
      communicationChannels: { type: 'array', items: { type: 'string' }, enum: ['slack', 'teams', 'sms', 'radio', 'app-push'], description: 'Staff communication channels' },
    },
    required: ['baseUrl', 'token', 'provider'],
  },
  inputSchema: {
    type: 'object',
    properties: {
      event: { type: 'string', description: 'Event identifier' },
      sessionId: { type: 'string', format: 'reference', 'x-referenceSource': 'event-sessions', description: 'Session/agenda item' },
      attendeeId: { type: 'string', format: 'reference', 'x-referenceSource': 'event-attendees', description: 'Attendee' },
      tableId: { type: 'string', format: 'reference', 'x-referenceSource': 'event-tables', description: 'Table' },
      seatData: { type: 'object', description: 'Seating assignment data' },
      checkInData: { type: 'object', description: 'Check-in data: method, timestamp, location' },
      issueData: { type: 'object', description: 'Issue: type, severity, location, description, assignedTo' },
      alertData: { type: 'object', description: 'Broadcast: message, channels, recipients, urgency' },
      dryRun: SchemaProps.boolean({ description: 'Validate without executing' }),
    },
    required: ['event'],
  },
  outputSchema: EVENT_EXTERNAL_OUTPUT_SCHEMA,
  timeoutMs: 60000,
  // v9: an aid Skill assembles aids and returns a work product; it does not
// write to an external system. This one reaches a provider and mutates there,
// so it is represent and sits behind the approval gate.
  confirmBeforeSend: true,
manifest: { actionLabel: 'Run day-of operations', emitEvent: 'event.day_of_operations.executed' },
isSkill: true,
});

DAY_OF_OPERATIONS.domainKnowledge = 'Event day-of operations: check-in workflows, seating assignment, real-time attendance monitoring, issue escalation, and run-of-show execution across event management platforms';
DAY_OF_OPERATIONS.triggers = [
  // OD-28 D1: was an Event trigger on an external event-day event id with no
  // producer anywhere in `services/`. The required `event` input is a bare
  // identifier a person supplies — per v7 §0.14 the honest trigger is User.
  // The unproducible edge is removed entirely (response-drafting precedent:
  // no declared edge without a producer).
  {
    kind: 'user',
    phrase_examples: [
      'Run day-of operations for event Austin Gala 2026',
      'Open the operations dashboard for this event',
      'Start check-in monitoring for my event',
    ],
  },
];

export { DAY_OF_OPERATIONS };
