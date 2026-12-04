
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
  { kind: 'event' as const, on: 'intake submission, appointment change, care-plan request, or guideline update', eventId: 'healthcare.appointment.scheduled' },
  { kind: 'event' as const, eventSource: 'healthcare-collection-change', on: 'workflow, evidence, education, or intake data is available for review', externalEvent: true, eventId: 'healthcare.external.care_data.updated' },
]

const carePlanConfig = createSchemaRecord({
  healthcareHome: SchemaProps.text({ description: 'Healthcare workspace path or base URL; defaults to ASSISTANT_HOME' }),
  defaultLanguage: SchemaProps.text({ description: 'Default language for the educational briefing', default: 'English' }),
  requireClinicianReview: SchemaProps.boolean({ description: 'Require clinician review before using the briefing', default: true }),
})

const healthcarePatientCarePlanEducationalBriefingCopilot = createDeclarativeCodeSkill({
  id: 'healthcare-patient-care-plan-educational-briefing-copilot',
  isSkill: true,
  name: 'Patient Care Plan & Educational Briefing Co-Pilot',
  description: 'Generate a structured, plain-language care-plan briefing from supplied clinician-authored condition, goals, medications, and education topics without changing treatment.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  domainKnowledge: 'Care plan development, medication management, and patient education briefing',
  inputSchema: createSchemaRecord({
    condition: SchemaProps.text({ description: 'Condition or care need supplied by the clinician' }),
    careNeed: SchemaProps.text({ description: 'Optional alternate label for the care need' }),
    goals: SchemaProps.stringArray({ description: 'Patient or clinician goals' }),
    medications: SchemaProps.objectArray(SchemaProps.object({
      name: SchemaProps.text({ description: 'Medication or therapy name' }),
      instruction: SchemaProps.text({ description: 'Clinician-provided instruction' }),
    }), { description: 'Current medications or therapies' }),
    educationTopics: SchemaProps.stringArray({ description: 'Topics to explain to the patient' }),
    followUp: SchemaProps.text({ description: 'Clinician-defined follow-up interval' }),
  }, { required: ['condition', 'goals', 'educationTopics'] }),
  outputSchema: healthcareResultSchema('Structured care plan: goals, medications, education topics, briefing, and safety boundary'),
  triggers,
  manifest: {
    configSchema: carePlanConfig,
    healthcareHome: 'ASSISTANT_HOME',
    lowerOrderTools: ['healthcare-care-plan-drafter'],
    ui: { view: 'care-plan' },
    metadata: metadata
  },
  handler: async function handler(input, ctx) {
      const NL = '\n';
      const SAFETY = 'Decision support and education only: do not diagnose, prescribe, change treatment, or make autonomous clinical decisions; use only authorized minimum-necessary data and approved secure endpoints for PHI; a qualified clinician must review all outputs.';

      function fail(status: string, message: string, title: string) {
        return {
          success: false,
          status: status,
          error: message,
          data: null,
          present: [{ id: 'notice', title: title, kind: 'text', body: message + NL + NL + SAFETY }],
        };
      }

      // Audit 1 Fix C: on the healthcare events the care plan arrives as
      // `upstreamData` and the previous handler read only flat inputs — so every
      // event-triggered run returned not-connected and the arriving plan died
      // with the run. The envelope is the emitting run's result or the external
      // payload directly, or an executor envelope whose `output` is its JSON.
      const upstream = (function resolveUpstreamEnvelope() {
        let envelope = input && input.upstreamData;
        if (!envelope || typeof envelope !== 'object') return null;
        if (typeof envelope.output === 'string') {
          try { envelope = JSON.parse(envelope.output); } catch { return null; }
        }
        return envelope && typeof envelope === 'object' ? envelope : null;
      })();
      const upstreamData = upstream ? (upstream.data && typeof upstream.data === 'object' ? upstream.data : upstream) : {};

      const condition = String(input.condition || input.careNeed || upstreamData.condition || upstreamData.careNeed || '');
      const goals = Array.isArray(input.goals) && input.goals.length ? input.goals : (Array.isArray(upstreamData.goals) ? upstreamData.goals : []);
      const medications = Array.isArray(input.medications) && input.medications.length ? input.medications : (Array.isArray(upstreamData.medications) ? upstreamData.medications : []);
      const educationTopics = Array.isArray(input.educationTopics) && input.educationTopics.length ? input.educationTopics : (Array.isArray(upstreamData.educationTopics) ? upstreamData.educationTopics : []);

      if (!condition || !goals.length || !educationTopics.length) {
        return fail('not-connected', 'Not connected: condition, goals, and education topics are required', 'Input required');
      }

      const medicationLines = medications.map((medication: any) => {
        const name = typeof medication === 'string' ? medication : ((medication && medication.name) || 'unnamed therapy');
        const instruction = typeof medication === 'string' ? '' : String((medication && medication.instruction) || '');
        return { name, instruction: instruction || 'verify the instruction with the prescribing clinician' };
      });

      // Education content is structural only: the topics are listed verbatim from the supplied input so
      // the user can confirm which topics were covered. No explanatory prose is invented.
      const topicLines = educationTopics.map((topic: any) => ({
        topic: String(topic),
        format: 'plain-language briefing',
        note: 'Topic supplied by the clinician; a human clinician should explain it in plain language.',
      }));

      const goalRanked = goals.map((goal: any, index: number) => ({
        rank: index + 1,
        goal: String(goal),
        measure: 'patient-reported or clinician-defined target',
      }));

      // ---- Report -----------------------------------------------------------------
      const lines = [];
      lines.push('Patient care-plan briefing for: ' + condition);
      lines.push('');
      lines.push('Care goals (' + goals.length + '):');
      goalRanked.forEach(function (g: any) {
        lines.push('  ' + g.rank + '. ' + g.goal + '  [measure: ' + g.measure + ']');
      });
      lines.push('');
      if (medicationLines.length > 0) {
        lines.push('Medications / therapies (' + medicationLines.length + '):');
        medicationLines.forEach(function (m: any) {
          lines.push('  - ' + m.name + (m.instruction ? '  (' + m.instruction + ')' : ''));
        });
        lines.push('  Medication details are copied from the supplied plan; do not start, stop, or change a dose from this briefing.');
        lines.push('');
      } else {
        lines.push('Medications / therapies: none supplied. Verify with the prescribing clinician.');
        lines.push('');
      }
      lines.push('Education topics (' + educationTopics.length + ') - structural coverage only, not clinical instruction:');
      topicLines.forEach(function (t: any, i: number) {
        lines.push('  ' + (i + 1) + '. ' + t.topic);
      });
      lines.push('  These topics are listed verbatim from what the clinician supplied. A human clinician should explain each topic in plain language.');
      lines.push('');
      lines.push('Teach-back questions:');
      lines.push('  - Please describe the plan in your own words.');
      lines.push('  - What questions or concerns should the care team address?');
      lines.push('');
      lines.push(SAFETY);

      // Audit 1 Fix C: the briefing is durable under care_reviews, appended per
      // run (newest first, bounded) — the review trail a clinician works from.
      const reviews = ctx.store.load('care_reviews', []);
      const reviewList = Array.isArray(reviews) ? reviews : [];
      reviewList.unshift({
        id: 'review_' + Date.now(),
        kind: 'care-plan-briefing',
        condition: condition,
        goals: goalRanked,
        medications: medicationLines,
        education: topicLines,
        createdAt: new Date().toISOString(),
        source: upstream ? 'event' : 'manual',
      });
      ctx.store.save('care_reviews', reviewList.slice(0, 50));

      return {
    success: true,
    status: 'local',
    data: {
      condition,
      goals: goalRanked,
      medications: medicationLines,
      education: topicLines,
      briefing: {
        purpose: 'This briefing summarizes the supplied care plan for ' + condition + '.',
        medicationSafety: 'Medication details are copied from the supplied plan; do not start, stop, or change a dose from this briefing.',
        teachBack: ['Please describe the plan in your own words.', 'What questions or concerns should the care team address?'],
      },
      disclaimer: 'This briefing is for education and decision support only. Do not start, stop, or change treatment from this output. A qualified clinician must review all content.',
      safetyBoundary: SAFETY,
    },
    present: [
      { id: 'briefing', title: 'Care plan briefing', kind: 'text', body: lines.join(NL) },
    ],
  };
    }
  })

healthcarePatientCarePlanEducationalBriefingCopilot.configSchema = carePlanConfig

withUxMetadata(healthcarePatientCarePlanEducationalBriefingCopilot.inputSchema as SchemaRecord)
if (healthcarePatientCarePlanEducationalBriefingCopilot.configSchema) withUxMetadata(healthcarePatientCarePlanEducationalBriefingCopilot.configSchema)

export { healthcarePatientCarePlanEducationalBriefingCopilot }
