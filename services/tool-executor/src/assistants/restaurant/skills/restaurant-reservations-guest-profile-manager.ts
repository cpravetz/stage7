import { Tool } from '../../../types';
import { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } from '../../../adk/code-skill-factory';
import { serPreambleData, serializePreamble } from '../../../adk/code-skill-factory/preamble-serializer';
import { restaurantResultSchema, RESTAURANT_SAFETY_BOUNDARY, RESTAURANT_PRESENT_SCHEMA } from '../restaurant-contract';
import {
  SAFETY_BOUNDARY,
  NL,
  buildPresentNotice,
  resolveUpstreamEnvelope,
  extractProfileData,
  hasProfileData,
  storeProfile,
  buildDryRunReport,
  buildSuccessResponse,
} from './reservations-helpers';

const RESTAURANT_RESERVATIONS_GUEST_PROFILE_MANAGER_CONFIG = createSchemaRecord({
  defaultPartySize: SchemaProps.number({ description: 'Default party size for new reservations', default: 2 }),
  endpointUrl: SchemaProps.url({ description: 'Reservation system endpoint URL' }),
});

const RESTAURANT_RESERVATIONS_GUEST_PROFILE_MANAGER_INPUT = createSchemaRecord({
  guestId: SchemaProps.text({ description: 'Guest identifier' }),
  name: SchemaProps.text({ description: 'Guest full name' }),
  phone: SchemaProps.text({ description: 'Guest phone number' }),
  email: SchemaProps.email({ description: 'Guest email' }),
  preferences: SchemaProps.object({}, { description: 'Guest preferences (dietary, seating, etc.)' }),
  reservationId: SchemaProps.text({ description: 'Reservation identifier' }),
  date: SchemaProps.text({ description: 'Reservation date (YYYY-MM-DD)' }),
  partySize: SchemaProps.number({ description: 'Number of guests' }),
  tableId: SchemaProps.text({ description: 'Table assignment' }),
  status: SchemaProps.select(['pending', 'confirmed', 'cancelled', 'no-show'], { description: 'Reservation status' }),
  dryRun: SchemaProps.boolean({ description: 'Run in dry-run mode without executing', default: true }),
});

export const RESTAURANT_RESERVATIONS_GUEST_PROFILE_MANAGER = createDeclarativeCodeSkill({
  id: 'restaurant-reservations-guest-profile-manager',
  name: 'Restaurant Reservations & Guest Profile Manager',
  description: 'Manage guest profiles, reservations, and reservation history with dry-run defaults and explicit confirmation requirements for live endpoint actions. Returns not-connected when reservation endpoint is not configured.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: RESTAURANT_RESERVATIONS_GUEST_PROFILE_MANAGER_INPUT,
  outputSchema: restaurantResultSchema('Guest profile or reservation record'),
  triggers: [
    {
      kind: 'user',
      phrase_examples: [
        'Make a reservation',
        'Book a table',
        'Create guest profile',
        'Check reservation status',
      ],
    },
    { kind: 'event', on: 'A new reservation is requested', externalEvent: true, eventId: 'restaurant.external.booking_request.received' },
  ],
  emitEvent: 'restaurant.reservation.requested',
  isSkill: true,
  confirmBeforeSend: true,
  domainKnowledge: 'Restaurant reservation management, guest profile tracking, and booking coordination',
  manifest: {
    configSchema: RESTAURANT_RESERVATIONS_GUEST_PROFILE_MANAGER_CONFIG
  },
  preamble: [
    serPreambleData('SAFETY_BOUNDARY', SAFETY_BOUNDARY),
    serPreambleData('NL', NL),
    serializePreamble([
      buildPresentNotice, resolveUpstreamEnvelope, extractProfileData, hasProfileData,
      storeProfile, buildDryRunReport, buildSuccessResponse,
    ]),
  ].join('\n'),
  handler: async function handler(input, ctx) {
    const endpoint = String(ctx.config?.endpointUrl || '');
    const dryRun = input.dryRun !== false;
    const confirmBeforeSend = input.confirmBeforeSend !== false;

    const upstream = resolveUpstreamEnvelope(input);
    const upstreamData = upstream
      ? (upstream.data && typeof upstream.data === 'object' ? upstream.data : (upstream.payload && typeof upstream.payload === 'object' ? upstream.payload : upstream))
      : {};

    const profile = extractProfileData(input, upstreamData);

    const hasData = hasProfileData(profile);
    if (hasData) {
      storeProfile(ctx, profile, endpoint, upstream);
    }

    if (!endpoint) {
      return buildPresentNotice('Not connected', 'Restaurant reservation endpoint is not configured in skill configuration. Reservation operations require a live endpoint. The guest details above were staged locally under guest profiles, but no reservation system was contacted and no live profile was created or modified.');
    }

    if (dryRun || !confirmBeforeSend) {
      const lines = buildDryRunReport(profile, endpoint);
      return buildSuccessResponse(profile, lines);
    } else {
      return buildPresentNotice('Confirmation required', 'A live reservation operation was requested but explicit confirmation was not received. No guest profile was created on the live endpoint.');
    }
  }
});
RESTAURANT_RESERVATIONS_GUEST_PROFILE_MANAGER.configSchema = RESTAURANT_RESERVATIONS_GUEST_PROFILE_MANAGER_CONFIG;