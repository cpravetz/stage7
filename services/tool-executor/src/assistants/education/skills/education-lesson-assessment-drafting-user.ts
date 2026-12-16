// @ts-nocheck

import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import { EDUCATION_PREAMBLE } from './education-lesson-assessment-drafting-user/preamble';
import {
  SUPPORTED_TASKS,
  CONTENT_FORMATS,
  QUIZ_TYPES,
  DIFFICULTY_LEVELS,
  ACTIVITY_TYPES,
} from './education-lesson-assessment-drafting-user/constants';

/**
 * User half of the education-lesson-assessment-drafting split. It was
 * event-triggered ("A submission is received for grading") while requiring
 * task/subject/topic, which a grading event does not supply, so the trigger
 * over-promised. This half is user-triggered; the scheduled half
 * (education-lesson-assessment-drafting-scheduled) covers configured courses.
 */
export const LESSON_ASSESSMENT_DRAFTING_USER = createDeclarativeCodeSkill({
  id: 'education-lesson-assessment-drafting-user',
  name: 'Lesson & Assessment Drafting',
  description: 'Drafts lesson plans, quizzes, activities, and multimedia-integrated content for a teacher to review, from the subject and topic you give it.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  confirmBeforeSend: true,
  emitEvent: 'education.drafting.drafted',
  isSkill: true,
  domainKnowledge: 'Curriculum standards alignment, lesson design, assessment authoring, and rubric construction for teacher review',
  inputSchema: {
    type: 'object',
    properties: {
      task: SchemaProps.select(SUPPORTED_TASKS, { description: 'What to draft' }),
      subject: SchemaProps.text({ description: 'Subject area (e.g., Mathematics, Science, ELA, History)' }),
      grade: SchemaProps.text({ description: 'Grade level (e.g., "5", "9-10", "11-12")' }),
      topic: SchemaProps.text({ description: 'Specific topic or unit' }),
      duration: SchemaProps.number({ description: 'Lesson duration in minutes', default: 60 }),
      standards: SchemaProps.stringArray({ description: 'Curriculum standards codes (e.g., CCSS.MATH.CONTENT.5.NF.A.1)' }),
      objectives: SchemaProps.stringArray({ description: "Learning objectives (will generate from Bloom's if empty)" }),
      learnerProfile: { type: 'object', description: 'Learner context: reading level, interests, accommodations, prior knowledge' },
      quizType: SchemaProps.select(QUIZ_TYPES, { description: 'Quiz format', default: 'mixed' }),
      questionCount: SchemaProps.number({ description: 'Number of questions', default: 10 }),
      difficulty: SchemaProps.select(DIFFICULTY_LEVELS, { description: 'Difficulty level', default: 'medium' }),
      activityType: SchemaProps.select(ACTIVITY_TYPES, { description: 'Activity type', default: 'discussion' }),
      multimedia: SchemaProps.stringArray({ description: 'Multimedia elements to integrate: video, simulation, audio, interactive, vr-ar' }),
      contentFormat: SchemaProps.select(CONTENT_FORMATS, { description: 'Content format', default: 'handout' }),
    },
    required: ['task', 'subject', 'topic'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      success: { type: 'boolean', description: 'Whether the draft was generated and stored' },
      data: { type: ['object', 'null'], description: 'Generated draft, or null when generation fails' },
      error: { type: 'string', description: 'Validation or generation error when unsuccessful' },
    },
    required: ['success'],
  },
  triggers: [
    {
      kind: 'user',
      phrase_examples: [
        'Draft a lesson plan on fractions',
        'Write a quiz for this unit',
        'Create a group activity for this topic',
      ],
    },
  ],
  manifest: {
    lowerOrderTools: [
      'education-assessment-content-generator',
      'education-assessment-content-reviewer',
    ],
    timeoutMs: 300_000,
  },
  preamble: EDUCATION_PREAMBLE,
  handler: async function handler(input, ctx) {
    return mainHandler(input, ctx);
  },
});
