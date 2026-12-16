import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import { serializePreamble } from '../../../adk/code-skill-factory/preamble-serializer';
import { parseScheduledInput, buildDraftRecord, processCourse, buildSummary } from './education-lesson-assessment-drafting-scheduled-helpers';

/**
 * Scheduled half of the education-lesson-assessment-drafting split.
 *
 * Identifies courses in the configured set that have no assessment drafted yet
 * and drafts one per gap. `courseId` is a required selector so the sweep is
 * scoped to known courses rather than the whole catalogue.
 */
export const LESSON_ASSESSMENT_DRAFTING_SCHEDULED = createDeclarativeCodeSkill({
  id: 'education-lesson-assessment-drafting-scheduled',
  name: 'Lesson & Assessment Sweep',
  description: 'Scheduled sweep of configured courses, drafting assessments for courses that have none.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  confirmBeforeSend: true,
  emitEvent: 'education.assessment.drafted',
  isSkill: true,
  domainKnowledge: 'Curriculum standards alignment, lesson design, assessment authoring, and rubric construction for teacher review',
  inputSchema: {
    type: 'object',
    properties: {
      runReason: SchemaProps.text({ description: 'Why this run was invoked (schedule, manual)' }),
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      success: { type: 'boolean', description: 'Whether the sweep ran and stored its result' },
      data: { type: 'object', description: 'Sweep summary and the gaps it filled' },
      error: { type: 'string', description: 'Validation or generation error when unsuccessful' },
    },
    required: ['success'],
  },
  configSchema: {
    type: 'object',
    properties: {
      courseId: { type: 'array', items: { type: 'string' }, description: 'Course store keys in scope for this sweep' },
      gradeLevels: { type: 'array', items: { type: 'string' }, description: 'Only sweep courses in these grade levels' },
      cadence: { type: 'string', description: 'Cron expression or schedule id for this run' },
    },
    required: ['courseId'],
    additionalProperties: false,
  },
  triggers: [
    { kind: 'schedule', cron: '0 5 * * 1' },
  ],
  manifest: {},
  preamble: serializePreamble([parseScheduledInput, buildDraftRecord, processCourse, buildSummary]),
  handler: async function handler(input, ctx) {
    const { courseIds, gradeLevels, cadence, runReason } = parseScheduledInput(ctx, input);
    const drafts: Array<Record<string, any>> = ctx.store.load('drafts', []);
    const existingCourseIds = new Set(
      (drafts as Array<Record<string, any>>)
        .filter((d: Record<string, any>) => d?.courseId)
        .map((d: Record<string, any>) => String(d.courseId)),
    );
    const inScope: string[] = [];
    const outOfScope: string[] = [];
    const alreadyCovered: string[] = [];
    const gaps: string[] = [];
    const drafted: Array<Record<string, unknown>> = [];
    for (const courseId of courseIds) {
      const outcome = processCourse(courseId, ctx, existingCourseIds, gradeLevels, runReason, drafts);
      if (outcome.kind === 'outOfScope') { outOfScope.push(courseId); continue; }
      if (outcome.kind === 'alreadyCovered') { alreadyCovered.push(courseId); continue; }
      inScope.push(courseId);
      gaps.push(courseId);
      drafted.push({ courseId, draftId: outcome.draftId });
    }
    ctx.store.save('drafts', drafts);
    const summary = buildSummary(runReason, cadence, gradeLevels, courseIds, inScope, outOfScope, alreadyCovered, drafted);
    return {
      success: true,
      data: summary,
      present: [
        ctx.render.text(
          'report',
          'Assessment Gap Sweep',
          `Swept ${inScope.length} course(s); ${drafted.length} needed an assessment and ${alreadyCovered.length} already had one. All drafts need teacher review.`,
        ),
      ],
    };
  },
});