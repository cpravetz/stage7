
import { Tool } from '../../../types';
import { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } from '../../../adk/code-skill-factory';
import { restaurantResultSchema, RESTAURANT_SAFETY_BOUNDARY, RESTAURANT_PRESENT_SCHEMA } from '../restaurant-contract';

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
  handler: async function handler(input, ctx) {
      const NL = '\n';
      const SAFETY = "food safety / allergen protocol";
      const endpoint = String(ctx.config?.endpointUrl || '');
      const dryRun = input.dryRun !== false;
      const confirmBeforeSend = input.confirmBeforeSend !== false;

      function fail(status: string, message: string, title: string) {
        return         {
        success: false,
        status: status,
        error: message,
        data: null,
        present: [{ id: 'notice', title: title, kind: 'text', body: message + NL + NL + SAFETY }],
        };
      }

      function presentNotice(title: string, body: string) {
        return         {
        success: false,
        status: 'not-connected',
        connected: false,
        data: null,
        error: null,
        present: [{ id: 'notice', title: title, kind: 'text', body: body + NL + NL + SAFETY }],
        };
      }

      // Audit 1 Fix C: on `restaurant.external.booking_request.received` the
      // booking request arrives as `upstreamData` and the previous handler read
      // only flat `input.*` fields — so an event-triggered run assembled a guest
      // of 'Unknown' and the booking payload died with the run. The envelope is
      // the external payload directly, or an executor envelope whose `output` is
      // the payload's JSON (the shape the career Advisor unwraps).
      const upstream = (function resolveUpstreamEnvelope() {
        let envelope = input && input.upstreamData;
        if (!envelope || typeof envelope !== 'object') return null;
        if (typeof envelope.output === 'string') {
          try { envelope = JSON.parse(envelope.output); } catch { return null; }
        }
        return envelope && typeof envelope === 'object' ? envelope : null;
      })();
      const upstreamData = upstream
        ? (upstream.data && typeof upstream.data === 'object' ? upstream.data : (upstream.payload && typeof upstream.payload === 'object' ? upstream.payload : upstream))
        : {};

      const guestId = input.guestId || upstreamData.guestId || ('guest_' + Date.now());
      const name = input.name || upstreamData.name || upstreamData.guestName || 'Unknown';
      const phone = input.phone || upstreamData.phone || '';
      const email = input.email || upstreamData.email || '';
      const preferences = input.preferences || upstreamData.preferences || {};
      const profile = { id: guestId, name, phone, email, preferences };

      // Audit 1 Fix C: the assembled profile is durable under guest_profiles —
      // the record the dry-run path claims to create — reconciled by guest id, so
      // the booking request's data survives the run and later skills can read it.
      // Staged before the endpoint gate: a not-connected run still leaves the
      // arriving booking staged locally instead of losing it.
      const hasProfileData = (name && name !== 'Unknown') || phone || email || (preferences && typeof preferences === 'object' && Object.keys(preferences).length > 0);
      if (hasProfileData) {
        const profiles = ctx.store.load('guest_profiles', []);
        const list = Array.isArray(profiles) ? profiles : [];
        const stored = {
          ...profile,
          status: endpoint ? 'staged' : 'not-connected',
          updatedAt: new Date().toISOString(),
          source: upstream ? 'event' : 'manual',
        };
        const existingIdx = list.findIndex((p: any) => p && p.id === guestId);
        if (existingIdx >= 0) list[existingIdx] = stored; else list.unshift(stored);
        // Reconciled by guest id, so the cap only bounds distinct guests.
        ctx.store.save('guest_profiles', list.slice(0, 100));
      }

      if (!endpoint) {
        return presentNotice('Not connected', 'Restaurant reservation endpoint is not configured in skill configuration. Reservation operations require a live endpoint. The guest details above were staged locally under guest profiles, but no reservation system was contacted and no live profile was created or modified.');
      }

      if (dryRun || !confirmBeforeSend) {
        // ---- Report ------------------------------------------------------------------
        const lines = [];
        lines.push('Guest profile created (dry-run — no live endpoint mutation).');
        lines.push('');
        lines.push('Profile details:');
        lines.push('  Guest ID: ' + guestId);
        lines.push('  Name: ' + name);
        lines.push('  Phone: ' + (phone || '(not provided)'));
        lines.push('  Email: ' + (email || '(not provided)'));
        const prefKeys = Object.keys(preferences);
        if (prefKeys.length > 0) {
          lines.push('  Preferences:');
          prefKeys.forEach(function (key) { lines.push('    ' + key + ': ' + preferences[key]); });
        } else {
          lines.push('  Preferences: (none provided)');
        }
        lines.push('');
        lines.push('Endpoint: ' + endpoint + ' (dry-run, profile shown but not persisted remotely)');
        lines.push('');
        lines.push(SAFETY);
        return { success: true, data: profile, present: [{ id: 'report', title: 'Guest Profile (dry-run)', kind: 'text', body: lines.join(NL) }] };

      } else {
        return presentNotice('Confirmation required', 'A live reservation operation was requested but explicit confirmation was not received. No guest profile was created on the live endpoint.');
      }
    }
  });
RESTAURANT_RESERVATIONS_GUEST_PROFILE_MANAGER.configSchema = RESTAURANT_RESERVATIONS_GUEST_PROFILE_MANAGER_CONFIG;
