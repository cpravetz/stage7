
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

const decisionConfig = createSchemaRecord({
  healthcareHome: SchemaProps.text({ description: 'Healthcare workspace path or base URL; defaults to ASSISTANT_HOME' }),
  minimumEvidenceSources: SchemaProps.integer({ description: 'Minimum supplied evidence sources for a reviewable synthesis', default: 1 }),
  requireClinicianReview: SchemaProps.boolean({ description: 'Keep all decision-support output provider-review only', default: true }),
})

export const healthcareClinicalDecisionSupportEvaluator = createDeclarativeCodeSkill({
  id: 'healthcare-clinical-decision-support-evaluator',
  isSkill: true,
  name: 'Clinical Decision-Support Evaluator',
  description: 'Synthesize supplied patient symptoms, history, and evidence-based guideline inputs into provider-facing considerations with explicit safety boundaries and no autonomous diagnosis.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  domainKnowledge: 'Clinical symptom assessment, patient history analysis, and evidence-based guideline synthesis',
  inputSchema: createSchemaRecord({
    patient: SchemaProps.object({
      age: SchemaProps.integer({ description: 'Patient age in years' }),
      symptoms: SchemaProps.stringArray({ description: 'Patient-reported symptoms' }),
      history: SchemaProps.stringArray({ description: 'Relevant medical history' }),
    }, { description: 'Patient context for evaluation' }),
    guidelines: SchemaProps.objectArray(SchemaProps.object({
      name: SchemaProps.text({ description: 'Guideline or evidence source name' }),
      keywords: SchemaProps.stringArray({ description: 'Symptom keywords covered by the guideline' }),
      pathway: SchemaProps.text({ description: 'Supplied care pathway for clinician review' }),
      evidenceLevel: SchemaProps.text({ description: 'Evidence level supplied by the user' }),
    }), { description: 'Evidence-based guideline inputs' }),
  }, { required: ['patient', 'guidelines'] }),
  outputSchema: healthcareResultSchema('Provider-facing considerations: symptoms, red flags, ranked guideline matches, escalation, and safety boundary'),
  triggers,
  manifest: {
    configSchema: decisionConfig,
    healthcareHome: 'ASSISTANT_HOME',
    ui: { view: 'clinical-decision-support' },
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

      // Audit 1 Fix C: on the healthcare events (`appointment.scheduled`,
      // `referral.created`, `care_data.updated`) the patient context arrives as
      // `upstreamData` and the previous handler read only flat inputs — so every
      // event-triggered run returned not-connected and the arriving PHI died with
      // the run. The envelope is the emitting run's result or the external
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
      const upstreamPatient = upstreamData.patient && typeof upstreamData.patient === 'object'
        ? upstreamData.patient
        : { age: upstreamData.age, symptoms: upstreamData.symptoms, history: upstreamData.history };

      const patient = input.patient && typeof input.patient === 'object' ? input.patient : upstreamPatient;
      const symptoms = Array.isArray(patient.symptoms) ? patient.symptoms : [];
      const history = Array.isArray(patient.history) ? patient.history : [];
      const guidelines = Array.isArray(input.guidelines) ? input.guidelines : (Array.isArray(upstreamData.guidelines) ? upstreamData.guidelines : []);

      if (!symptoms.length || !guidelines.length) {
        return fail('not-connected', 'Not connected: patient symptoms and evidence-based guideline inputs are required', 'Input required');
      }

      const redFlags = symptoms.filter((item: any) => /chest pain|difficulty breathing|stroke|severe bleed|unconscious|suicidal/i.test(String(item)));
      const considerations = guidelines.map((guideline: any) => {
        const item = guideline && typeof guideline === 'object' ? guideline : {};
        const keywords = Array.isArray(item.keywords) ? item.keywords : [];
        const relevance = symptoms.filter((symptom: any) => keywords.some((keyword: any) => String(symptom).toLowerCase().includes(String(keyword).toLowerCase()))).length;
        return { guideline: item.name || 'unnamed guideline', relevance, pathway: item.pathway || 'clinician review required', evidenceLevel: item.evidenceLevel || 'not supplied' };
      }).sort((left: any, right: any) => right.relevance - left.relevance || String(left.guideline).localeCompare(String(right.guideline)));

      const escalation = redFlags.length ? 'urgent clinician or emergency-pathway review required' : 'routine clinician review';
      const patientAge = patient.age === undefined ? null : Number(patient.age);
      const ageText = patientAge !== null ? 'age ' + patientAge : 'this patient';

      // ---- Report ------------------------------------------------------------------
      const lines = [];
      lines.push('Summary: clinical decision-support review for ' + ageText + ' reporting ' + symptoms.length + ' symptom(s) and ' + guidelines.length + ' evidence-based guideline(s).');
      lines.push('');
      if (redFlags.length > 0) {
        lines.push('Red-flag symptom(s) identified: ' + redFlags.map(String).join(', ') + '.');
        lines.push('Escalation recommendation: ' + escalation + '.');
      } else {
        lines.push('No red-flag symptom(s) identified. Escalation recommendation: ' + escalation + '.');
      }
      lines.push('');
      const scored = considerations.filter(function (c: any) { return c.relevance > 0; });
      if (scored.length > 0) {
        lines.push('Guideline considerations (ranked by keyword relevance):');
        scored.forEach(function (c: any, i: number) {
          lines.push('  ' + (i + 1) + '. ' + c.guideline + ' - ' + c.relevance + ' of ' + symptoms.length + ' symptom(s) matched; pathway: ' + c.pathway + '; evidence level: ' + c.evidenceLevel);
        });
      } else {
        lines.push('No guideline keyword matched the supplied symptoms. All ' + guidelines.length + ' guideline(s) returned zero keyword relevance.');
      }
      lines.push('');
      lines.push('Relevant patient history: ' + (history.length ? history.join('; ') : 'none supplied'));
      lines.push('');
      lines.push(SAFETY);

      // Audit 1 Fix C: the review is the clinician-review trail — the only
      // record of what decision support advised for this patient — so it is
      // durable under care_reviews, appended per run (newest first, bounded).
      const reviews = ctx.store.load('care_reviews', []);
      const reviewList = Array.isArray(reviews) ? reviews : [];
      reviewList.unshift({
        id: 'review_' + Date.now(),
        kind: 'clinical-decision-support',
        patientAge: patientAge,
        symptoms: symptoms,
        history: history,
        redFlags: redFlags,
        considerations: considerations,
        escalation: escalation,
        reviewedAt: new Date().toISOString(),
        source: upstream ? 'event' : 'manual',
      });
      ctx.store.save('care_reviews', reviewList.slice(0, 50));

      return {
    success: true,
    status: 'local',
    data: {
      patientAge: patientAge,
      symptoms: symptoms,
      history: history,
      redFlags: redFlags,
      considerations: considerations,
      escalation: escalation,
      patientSpecificConsiderations: 'Synthesized ' + symptoms.length + ' symptom(s) against ' + guidelines.length + ' evidence-based guideline(s); ' + redFlags.length + ' red-flag symptom(s) identified; escalation: ' + escalation,
      safetyBoundary: SAFETY,
    },
    present: [
      { id: 'summary', title: 'Clinical decision-support review', kind: 'text', body: lines.join(NL) },
    ],
  };
    }
  })

healthcareClinicalDecisionSupportEvaluator.configSchema = decisionConfig
withUxMetadata(healthcareClinicalDecisionSupportEvaluator.inputSchema as SchemaRecord)
if (healthcareClinicalDecisionSupportEvaluator.configSchema) withUxMetadata(healthcareClinicalDecisionSupportEvaluator.configSchema)
