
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

const workflowConfig = createSchemaRecord({
  healthcareHome: SchemaProps.text({ description: 'Healthcare workspace path or base URL; defaults to ASSISTANT_HOME' }),
  accessWaitThresholdMinutes: SchemaProps.number({ description: 'Wait-time threshold in minutes for an access bottleneck', default: 30 }),
  billingDelayThresholdDays: SchemaProps.number({ description: 'Billing-delay threshold in days for a billing bottleneck', default: 7 }),
})

export const healthcareClinicalPracticeWorkflowEvaluator = createDeclarativeCodeSkill({
  id: 'healthcare-clinical-practice-workflow-evaluator',
  isSkill: true,
  name: 'Clinical Practice & Workflow Evaluator',
  description: 'Evaluate supplied scheduling, completion, no-show, wait-time, and billing-delay records to identify deterministic operational bottlenecks without making clinical claims.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  domainKnowledge: 'Healthcare clinic operations, scheduling metrics, workflow efficiency, and billing-delay analysis',
  inputSchema: createSchemaRecord({
    locationMetrics: SchemaProps.objectArray(SchemaProps.object({
      facility: SchemaProps.text({ description: 'Which practice or location this row covers' }),
      scheduled: SchemaProps.integer({ description: 'Appointments booked' }),
      completed: SchemaProps.integer({ description: 'Appointments seen' }),
      noShows: SchemaProps.integer({ description: 'Appointments the patient did not attend' }),
      avgWaitMinutes: SchemaProps.number({ description: 'Average wait time, in minutes' }),
      billingDelayDays: SchemaProps.number({ description: 'Average delay in billing, in days' }),
    }), { description: 'Appointment and billing figures for each practice location' }),
    accessWaitThresholdMinutes: SchemaProps.number({ description: 'Flag a wait longer than this many minutes', default: 30 }),
    billingDelayThresholdDays: SchemaProps.number({ description: 'Flag a billing delay longer than this many days', default: 7 }),
  }, { required: ['locationMetrics'] }),
  outputSchema: healthcareResultSchema('Per-location workflow metrics, set summary, bottlenecks, and recommendations'),
  triggers,
  manifest: {
    configSchema: workflowConfig,
    // Operational analytics is how this Skill measures the workflow it evaluates.
    lowerOrderTools: ['healthcare-operational-analytics'],
    healthcareHome: 'ASSISTANT_HOME',
    ui: { view: 'clinical-operations' },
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

      // Audit 1 Fix C: on the healthcare events the workflow records arrive as
      // `upstreamData` and the previous handler read only the flat
      // `locationMetrics` input — so every event-triggered run returned
      // not-connected and the arriving records died with the run. The envelope
      // is the emitting run's result or the external payload directly, or an
      // executor envelope whose `output` is its JSON.
      const upstream = (function resolveUpstreamEnvelope() {
        let envelope = input && input.upstreamData;
        if (!envelope || typeof envelope !== 'object') return null;
        if (typeof envelope.output === 'string') {
          try { envelope = JSON.parse(envelope.output); } catch { return null; }
        }
        return envelope && typeof envelope === 'object' ? envelope : null;
      })();
      const upstreamData = upstream ? (upstream.data && typeof upstream.data === 'object' ? upstream.data : upstream) : {};

      const rows = Array.isArray(input.locationMetrics) && input.locationMetrics.length
        ? input.locationMetrics
        : (Array.isArray(upstreamData.locationMetrics) ? upstreamData.locationMetrics
          : (Array.isArray(upstreamData.rows) ? upstreamData.rows
            : (Array.isArray(upstreamData.metrics) ? upstreamData.metrics : [])));
      if (!rows.length) {
        return fail('not-connected', 'Not connected: no workflow records were supplied', 'Input required');
      }

      const accessThreshold = Number(input.accessWaitThresholdMinutes ?? 30);
      const billingThreshold = Number(input.billingDelayThresholdDays ?? 7);

      const metrics = rows.map((row: any, index: number) => {
        const item = row && typeof row === 'object' ? row : {};
        const scheduled = Math.max(0, Number(item.scheduled ?? item.scheduledCount ?? 0));
        const completed = Math.max(0, Number(item.completed ?? 0));
        const noShows = Math.max(0, Number(item.noShows ?? 0));
        const avgWait = Math.max(0, Number(item.avgWaitMinutes ?? item.waitMinutes ?? 0));
        const billingDelay = Math.max(0, Number(item.billingDelayDays ?? 0));
        const utilization = scheduled > 0 ? Math.round(completed / scheduled * 10000) / 100 : 0;
        const noShowRate = scheduled > 0 ? Math.round(noShows / scheduled * 10000) / 100 : 0;
        const bottleneck = avgWait > accessThreshold ? 'access' : billingDelay > billingThreshold ? 'billing' : noShowRate > 15 ? 'retention' : 'none identified';
        return { rowId: item.id || ('row_' + (index + 1)), facility: item.facility || 'unspecified', scheduled, completed, noShows, utilization, noShowRate, avgWaitMinutes: avgWait, billingDelayDays: billingDelay, bottleneck };
      });

      const sum = (values: number[]) => values.reduce((total: number, value: number) => total + value, 0);
      const recommendations = [];
      if (metrics.some((item: any) => item.bottleneck === 'access')) recommendations.push('Review access capacity and wait-time handoffs.');
      if (metrics.some((item: any) => item.bottleneck === 'billing')) recommendations.push('Review billing-cycle delays and follow-up ownership.');
      if (metrics.some((item: any) => item.bottleneck === 'retention')) recommendations.push('Review no-show outreach and scheduling flexibility.');

      // ---- Report -----------------------------------------------------------------
      const lines = [];
      lines.push('Summary: clinical practice workflow review of ' + rows.length + ' record(s).');
      lines.push('');
      lines.push('Per-location metrics:');
      metrics.forEach(function (m: any) {
        lines.push('  ' + m.facility + ' (' + m.rowId + ')');
        lines.push('    Scheduled: ' + m.scheduled + ', Completed: ' + m.completed + ', No-shows: ' + m.noShows);
        lines.push('    Utilization: ' + m.utilization + '%, No-show rate: ' + m.noShowRate + '%');
        lines.push('    Avg wait: ' + m.avgWaitMinutes + ' min, Billing delay: ' + m.billingDelayDays + ' days');
        lines.push('    Bottleneck: ' + m.bottleneck);
      });
      lines.push('');
      lines.push('Set summary:');
      lines.push('  Total scheduled: ' + sum(metrics.map((item: any) => item.scheduled)));
      lines.push('  Total completed: ' + sum(metrics.map((item: any) => item.completed)));
      lines.push('  Total no-shows: ' + sum(metrics.map((item: any) => item.noShows)));
      lines.push('  avg utilization: ' + (metrics.length ? Math.round(sum(metrics.map((item: any) => item.utilization)) / metrics.length * 100) / 100 : 0) + '%');
      lines.push('  avg wait: ' + (metrics.length ? Math.round(sum(metrics.map((item: any) => item.avgWaitMinutes)) / metrics.length * 100) / 100 : 0) + ' min');
      lines.push('  avg billing delay: ' + (metrics.length ? Math.round(sum(metrics.map((item: any) => item.billingDelayDays)) / metrics.length * 100) / 100 : 0) + ' days');
      const bottlenecks = metrics.filter((item: any) => item.bottleneck !== 'none identified').map((item: any) => item.bottleneck);
      lines.push('  Bottlenecks identified: ' + (bottlenecks.length ? bottlenecks.join(', ') : 'none'));
      lines.push('');
      if (recommendations.length > 0) {
        lines.push('Recommendations:');
        recommendations.forEach(function (r: string) { lines.push('  - ' + r); });
      } else {
        lines.push('Recommendations: none — no thresholds exceeded.');
      }
      lines.push('');
      lines.push('Thresholds: access wait > ' + accessThreshold + ' min, billing delay > ' + billingThreshold + ' day(s), no-show rate > 15%.');
      lines.push('');
      lines.push(SAFETY);

      // Audit 1 Fix C: the review trail survives the run — the metrics and
      // recommendations are durable under care_reviews, appended per run
      // (newest first, bounded), so an operational review can be compared
      // against later ones.
      const reviews = ctx.store.load('care_reviews', []);
      const reviewList = Array.isArray(reviews) ? reviews : [];
      reviewList.unshift({
        id: 'review_' + Date.now(),
        kind: 'workflow-review',
        metrics: metrics,
        recommendations: recommendations,
        thresholds: { accessWaitMinutes: accessThreshold, billingDelayDays: billingThreshold },
        reviewedAt: new Date().toISOString(),
        source: upstream ? 'event' : 'manual',
      });
      ctx.store.save('care_reviews', reviewList.slice(0, 50));

      return {
    success: true,
    status: 'local',
    data: {
      metrics,
      summary: {
        totalScheduled: sum(metrics.map((item: any) => item.scheduled)),
        totalCompleted: sum(metrics.map((item: any) => item.completed)),
        totalNoShows: sum(metrics.map((item: any) => item.noShows)),
        avgUtilization: metrics.length ? Math.round(sum(metrics.map((item: any) => item.utilization)) / metrics.length * 100) / 100 : 0,
        avgNoShowRate: metrics.length ? Math.round(sum(metrics.map((item: any) => item.noShowRate)) / metrics.length * 100) / 100 : 0,
        avgWaitMinutes: metrics.length ? Math.round(sum(metrics.map((item: any) => item.avgWaitMinutes)) / metrics.length * 100) / 100 : 0,
        avgBillingDelayDays: metrics.length ? Math.round(sum(metrics.map((item: any) => item.billingDelayDays)) / metrics.length * 100) / 100 : 0,
        bottlenecks: bottlenecks,
      },
      recommendations,
      safetyBoundary: SAFETY,
    },
    present: [
      { id: 'report', title: 'Clinical practice workflow review', kind: 'text', body: lines.join(NL) },
    ],
  };
    }
  })

healthcareClinicalPracticeWorkflowEvaluator.configSchema = workflowConfig
withUxMetadata(healthcareClinicalPracticeWorkflowEvaluator.inputSchema as SchemaRecord)
if (healthcareClinicalPracticeWorkflowEvaluator.configSchema) withUxMetadata(healthcareClinicalPracticeWorkflowEvaluator.configSchema)
