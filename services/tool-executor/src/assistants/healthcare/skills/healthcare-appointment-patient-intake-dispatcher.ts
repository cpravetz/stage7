
import { SchemaRecord } from '../../../types'
import { createDeclarativeCodeSkill, SchemaProps, createSchemaRecord } from '../../../adk/code-skill-factory'
import { healthcareResultSchema } from '../healthcare-contract'

function withUxMetadata(schema: SchemaRecord): SchemaRecord {
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined
  if (!properties) return schema
  Object.entries(properties).forEach(([key, property], index) => {
    if (!property || typeof property !== 'object') return
    property.title = property.title || key.replace(/([A-Z])/g, ' $1').replace(/^./, (character) => character.toUpperCase())
    property.order = typeof property.order === 'number' ? property.order : index + 1
    property.hint = property.hint || property.description || 'See the tool documentation for details.'
  })
  return schema
}

const SAFETY_BOUNDARY = 'Decision support and education only: do not diagnose, prescribe, change treatment, or make autonomous clinical decisions; use only authorized minimum-necessary data and approved secure endpoints for PHI; a qualified clinician must review all outputs.'
const metadata = { domain: 'healthcare', persistenceEnv: 'ASSISTANT_HOME', HEALTHCARE_HOME: 'ASSISTANT_HOME', homeEnv: 'ASSISTANT_HOME', healthcareHome: 'ASSISTANT_HOME', clinicalSafetyBoundary: SAFETY_BOUNDARY }
const triggers = [
  { kind: 'user' as const, phrase_examples: ['evaluate clinic workflow', 'review this clinical case', 'create a care plan', 'stage intake dispatch'] },
  { kind: 'schedule' as const, cadence: 'daily' },
  { kind: 'event' as const, on: 'intake submission, appointment change, care-plan request, or guideline update', eventId: 'healthcare.referral.created' },
  { kind: 'event' as const, eventSource: 'healthcare-collection-change', on: 'workflow, evidence, education, or intake data is available for review', externalEvent: true, eventId: 'healthcare.external.care_data.updated' },
]

const intakeConfig = createSchemaRecord({
  endpointUrl: SchemaProps.url({ description: 'Healthcare intake endpoint URL; may also be supplied at runtime via configuration' }),
  accessToken: SchemaProps.password({
    description: 'Upstream access token (set in this Skill configuration, or a vault secret)',
    configKey: 'accessToken',
    label: 'upstream access token',
    isSecret: true,
  }),
  token: SchemaProps.password({
    description: 'Upstream API token (set in this Skill configuration, or a vault secret)',
    configKey: 'token',
    label: 'upstream API token',
    isSecret: true,
  }),
  defaultDryRun: SchemaProps.boolean({ description: 'Default intake execution to dry-run', default: true }),
})

const intake = createDeclarativeCodeSkill({
  id: 'healthcare-appointment-patient-intake-dispatcher',
  isSkill: true,
  name: 'Appointment & Patient Intake Dispatcher',
  description: 'Stage patient intake in dry-run mode by default and dispatch it to a configured healthcare endpoint only after explicit confirmation, with honest disconnected and safety states.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  confirmBeforeSend: true,
  emitEvent: 'healthcare.patient_intake.dispatched',
  domainKnowledge: 'Patient intake scheduling, appointment management, and healthcare endpoint dispatch coordination',
  inputSchema: createSchemaRecord({
    endpoint: SchemaProps.url({ description: 'Optional alternate intake endpoint override' }),
    payload: SchemaProps.object({}, { description: 'Patient intake payload to validate or dispatch' }),
    patient: SchemaProps.text({ description: 'Patient identifier used when payload is omitted' }),
    appointmentType: SchemaProps.text({ description: 'Appointment type used when payload is omitted' }),
    reasonForVisit: SchemaProps.text({ description: 'Reason for visit used when payload is omitted' }),
    requiredDocuments: SchemaProps.stringArray({ description: 'Documents required before the visit' }),
    documents: SchemaProps.stringArray({ description: 'Documents already supplied by the patient' }),
    pendingIntakeIds: SchemaProps.referenceArray('healthcare-pending-intakes', { description: 'Pending intakes used to derive queue position' }),
    queuePosition: SchemaProps.integer({ description: 'Optional explicit intake queue position' }),
    route: SchemaProps.text({ description: 'Optional routing destination or queue name' }),
    provider: SchemaProps.text({ description: 'Optional provider identifier for routing' }),
    facility: SchemaProps.text({ description: 'Optional facility identifier for routing' }),
    startTime: SchemaProps.text({ description: 'Optional appointment start time in ISO 8601 format' }),
    endTime: SchemaProps.text({ description: 'Optional appointment end time in ISO 8601 format' }),
    symptoms: SchemaProps.stringArray({ description: 'Symptoms used when payload is omitted' }),
    urgency: SchemaProps.select(['unknown', 'routine', 'urgent', 'emergency'], { description: 'Intake urgency; emergency intake is never auto-dispatched', default: 'unknown' }),
    dryRun: SchemaProps.boolean({ description: 'Validate and stage without dispatch; defaults to true', default: true }),
    confirmation: SchemaProps.boolean({ description: 'Explicit approval for a live intake dispatch', default: false }),
    confirmed: SchemaProps.boolean({ description: 'Alternate explicit approval flag for a live intake dispatch', default: false }),
  }),
  outputSchema: healthcareResultSchema('Intake payload, missing documentation, queue position, route, and response when dispatched'),
  triggers,
  manifest: {
    configSchema: intakeConfig,
    healthcareHome: 'ASSISTANT_HOME',
    endpointConfigKey: 'endpointUrl',
    ui: { view: 'intake-approval' },
    metadata: metadata
  },
  handler: async function handler(input, ctx) {
      const NL = '\n';
      const SAFETY = 'Decision support and education only: do not diagnose, prescribe, change treatment, or make autonomous clinical decisions; use only authorized minimum-necessary data and approved secure endpoints for PHI; a qualified clinician must review all outputs.';

      function presentNotice(title: string, body: string) {
        return [{ id: 'notice', title: title, kind: 'text', body: body + NL + NL + SAFETY }];
      }

      function emit(success: boolean, status: string, opts: any) {
        const opts2 = opts || {};
        stagePendingIntake(status, opts2.connected === true);
        return {
          success: success,
          status: status,
          connected: opts2.connected,
          endpoint: opts2.endpoint || null,
          data: opts2.data || null,
          error: opts2.error || null,
          present: opts2.present || [],
        };
      }

      // Audit 1 Fix C: on `healthcare.referral.created` or
      // `healthcare.external.care_data.updated` the referral or care-data payload
      // arrives as `upstreamData` and the previous handler read only the flat
      // `input.*` fields — so an event-triggered run held an empty intake and the
      // arriving PHI died with the run. The envelope is the external payload
      // directly, or an executor envelope whose `output` is the payload's JSON
      // (the same shape the career Advisor unwraps).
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

      const endpoint = String(input.endpointUrl || input.endpoint || String(ctx.config?.endpointUrl || ''));
      const token = String((ctx.getCredential ? (ctx.getCredential('token') || ctx.getCredential('accessToken')) : undefined) || '');
      const dryRun = input.dryRun === true || input.dryRun === undefined || input.dryRun !== false;
      const liveRequested = input.dryRun === false;
      const confirmationRequired = true;
      const confirmed = input.confirmation === true || input.confirmed === true;
      const payload = input.payload || {
        providerId: input.provider || upstreamData.providerId || null,
        patientId: input.patient || (upstreamData.patient && typeof upstreamData.patient === 'object' ? (upstreamData.patient.id || upstreamData.patient.identifier || null) : (upstreamData.patient || upstreamData.patientId)) || null,
        appointmentType: input.appointmentType || upstreamData.appointmentType || null,
        facilityId: input.facility || upstreamData.facilityId || null,
        startTime: input.startTime || upstreamData.startTime || upstreamData.appointmentTime || null,
        endTime: input.endTime || upstreamData.endTime || null,
        reasonForVisit: input.reasonForVisit || upstreamData.reasonForVisit || upstreamData.reason || null,
        symptoms: Array.isArray(input.symptoms) ? input.symptoms : (Array.isArray(upstreamData.symptoms) ? upstreamData.symptoms : []),
        urgency: input.urgency || upstreamData.urgency || 'unknown',
      };
      const requiredDocuments = Array.isArray(input.requiredDocuments) ? input.requiredDocuments : [];
      const suppliedDocuments = Array.isArray(input.documents) ? input.documents : [];
      const missingDocumentation = requiredDocuments.filter((document: any) => !suppliedDocuments.includes(document));
      const queuePosition = input.queuePosition === undefined ? (Array.isArray(input.pendingIntakeIds) ? input.pendingIntakeIds.length + 1 : null) : Number(input.queuePosition);
      const route = String(input.route || input.provider || input.facility || 'unassigned');

      // Audit 1 Fix C: the staged intake lands in the store this Skill's own
      // input schema already references (`healthcare-pending-intakes`), so the
      // PHI survives the run whether or not a dispatch happens — the record a
      // clinician reviews before confirming a live dispatch. Declared after the
      // constants it reads and fully hoisted, so emit's earlier definition can
      // call it on every outcome path.
      function stagePendingIntake(statusLabel: string, connected: boolean) {
        const hasContent = payload && typeof payload === 'object' && Object.keys(payload).some((key: string) => {
          const value = (payload as Record<string, unknown>)[key];
          return value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0);
        });
        if (!hasContent) return;
        const records = ctx.store.load('healthcare-pending-intakes', []);
        const list = Array.isArray(records) ? records : [];
        list.unshift({
          id: 'intake_' + Date.now(),
          status: statusLabel,
          connected: connected === true,
          route: route,
          queuePosition: queuePosition,
          missingDocumentation: missingDocumentation,
          payload: payload,
          receivedAt: new Date().toISOString(),
          source: upstream ? 'event' : 'manual',
        });
        // One record per intake arrival; the cap bounds a hot event feed.
        ctx.store.save('healthcare-pending-intakes', list.slice(0, 50));
      }

      if (!endpoint) {
        const body = 'No healthcare intake endpoint is configured. The intake was staged locally but was not sent to any system.';
        return emit(false, 'not-connected', {
        connected: false,
        endpoint: null,
        error: 'Not connected: no healthcare intake endpoint is configured',
        present: presentNotice('Not connected', body),
      });
      }

      if (payload.urgency === 'emergency') {
        const body = 'Emergency intake cannot be dispatched by this tool. Use the clinician-approved emergency pathway.';
        return emit(false, 'safety-escalation', {
        connected: false,
        endpoint: endpoint,
        dryRun: dryRun,
        missingDocumentation: missingDocumentation,
        queuePosition: queuePosition,
        route: route,
        data: { missingDocumentation, queuePosition, route },
        error: 'Emergency intake cannot be dispatched by this tool; use the clinician-approved emergency pathway.',
        present: presentNotice('Safety escalation', body),
      });
      }

      if (liveRequested && confirmationRequired && !confirmed) {
        const body = 'A live intake dispatch was requested but explicit confirmation was not received. No external request was sent.';
        return emit(false, 'confirmation-required', {
        connected: true,
        endpoint: endpoint,
        dryRun: false,
        missingDocumentation: missingDocumentation,
        queuePosition: queuePosition,
        route: route,
        data: { missingDocumentation, queuePosition, route },
        error: 'Explicit confirmation is required for live intake dispatch',
        present: presentNotice('Confirmation required', body),
      });
      }

      if (dryRun) {
        const payloadLines = [];
        payloadLines.push('Staged intake payload (no external request was sent):');
        payloadLines.push('');
        Object.entries(payload).forEach(function (entry) {
          var key = entry[0], val = entry[1];
          if (Array.isArray(val)) {
            payloadLines.push('  ' + key + ': ' + (val.length ? val.join(', ') : '(empty array)'));
          } else if (val && typeof val === 'object') {
            payloadLines.push('  ' + key + ': ' + JSON.stringify(val));
          } else {
            payloadLines.push('  ' + key + ': ' + (val === null ? 'null' : String(val)));
          }
        });
        payloadLines.push('');
        if (missingDocumentation.length > 0) {
          payloadLines.push('Missing required documentation: ' + missingDocumentation.join(', '));
        } else {
          payloadLines.push('Required documentation: all supplied');
        }
        payloadLines.push('Queue position: ' + (queuePosition === null ? 'not determined' : queuePosition));
        payloadLines.push('Route: ' + route);
        payloadLines.push('');
        payloadLines.push(SAFETY);

        return emit(true, 'dry-run', {
        connected: false,
        endpoint: endpoint,
        data: { source: 'local', payload: payload, missingDocumentation, queuePosition, route },
        present: [{ id: 'staged', title: 'Intake staged', kind: 'text', body: payloadLines.join(NL) }],
      });
      }

      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = 'Bearer ' + token;
        const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload) });
        const text = await response.text();
        let responseData = null;
        try { responseData = text ? JSON.parse(text) : null; } catch (_) { responseData = { text }; }

        if (!response.ok) {
          const body = 'The intake endpoint returned HTTP ' + response.status + '. The intake was not registered.';
          return emit(false, 'error', {
          connected: true,
          endpoint: endpoint,
          data: { source: 'external', payload: payload, missingDocumentation, queuePosition, route, response: { status: response.status, data: responseData }, dryRun: false },
          error: 'Intake endpoint returned HTTP ' + response.status,
          present: presentNotice('Dispatch failed', body),
        });
          return;
        }

        const respLines = [];
        respLines.push('Intake dispatched to ' + endpoint + '.');
        respLines.push('');
        respLines.push('Response status: ' + response.status);
        if (responseData && typeof responseData === 'object') {
          const keys = Object.keys(responseData);
          if (keys.length > 0) {
            respLines.push('Response data:');
            keys.forEach(function (key) {
              respLines.push('  ' + key + ': ' + String(responseData[key]));
            });
          } else {
            respLines.push('Response body: (empty object)');
          }
        } else if (responseData !== null) {
          respLines.push('Response body: ' + String(responseData));
        } else {
          respLines.push('Response body: (empty)');
        }
        respLines.push('');
        if (missingDocumentation.length > 0) {
          respLines.push('Missing required documentation: ' + missingDocumentation.join(', '));
        }
        respLines.push('Route: ' + route);
        respLines.push('');
        respLines.push(SAFETY);

        return emit(true, 'live', {
        connected: true,
        endpoint: endpoint,
        data: { source: 'external', payload: payload, missingDocumentation, queuePosition, route, response: { status: response.status, data: responseData }, dryRun: false },
        present: [{ id: 'dispatched', title: 'Intake dispatched', kind: 'text', body: respLines.join(NL) }],
      });
      } catch (error) {
        const body = 'The intake endpoint could not be reached: ' + (error instanceof Error ? error.message : String(error)) + '. No external request was sent.';
        return emit(false, 'error', {
        connected: true,
        endpoint: endpoint,
        data: { source: 'external', payload: payload, missingDocumentation, queuePosition, route, dryRun: false },
        error: error instanceof Error ? error.message : String(error),
        present: presentNotice('Dispatch failed', body),
      });
      }
    }
  })

intake.configSchema = intakeConfig
withUxMetadata(intake.inputSchema as SchemaRecord)
if (intake.configSchema) withUxMetadata(intake.configSchema)

export { intake as APPOINTMENT_PATIENT_INTAKE_DISPATCHER }
