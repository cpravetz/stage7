import { Tool, SchemaRecord } from '../../../types';
import { createExternalActionSkill, SchemaProps } from '../../../adk/code-skill-factory';

const EDUCATION_EXTERNAL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    status: { type: 'string' },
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
  required: ['success', 'status', 'system', 'action', 'request', 'response', 'error'],
};

export const LEARNER_INSIGHT = createExternalActionSkill({
  id: 'education-learner-insight',
  name: 'Learner Insight',
  description: 'Analyze learning analytics, learning styles, performance, progress, and motivation from connected LMS/assessment platforms. Hybrid: pulls real data then reasons on it.',
  system: 'education_analytics',
  action: 'analyze_learner',
  endpoint: { configKey: 'EDUCATION_LMS_ENDPOINT', method: 'POST' },
  auth: {
    type: 'bearer',
    credentialEnvKeyMap: { token: 'EDUCATION_LMS_ACCESS_TOKEN' },
  },
  configSchema: {
    type: 'object',
    properties: {
      baseUrl: { type: 'string', description: 'LMS/analytics platform base URL' },
      token: { type: 'string', description: 'LMS bearer token', envVar: 'EDUCATION_LMS_ACCESS_TOKEN', configKey: 'education.lms.token' },
      provider: { type: 'string', enum: ['canvas', 'google-classroom', 'schoology', 'brightspace', 'powerschool', 'infinite-campus', 'custom'], description: 'LMS provider' },
      defaultCourseId: { type: 'string', description: 'Default course context' },
      dataSources: { type: 'array', items: { type: 'string' }, description: 'Enabled data sources: assignments, grades, attendance, discussions, logins, assessments' },
      analyticsTypes: { type: 'array', items: { type: 'string' }, enum: ['learning-styles', 'performance', 'progress', 'motivation', 'engagement', 'at-risk'], description: 'Analytics modules enabled' },
      gradebookMapping: { type: 'object', description: 'Gradebook category mapping' },
    },
    required: ['baseUrl', 'token', 'provider'],
  },
  inputSchema: {
    type: 'object',
    properties: {
      learner: SchemaProps.text({ description: 'Select learner' }),
      courseId: { type: 'string', description: 'Course identifier' },
      dateRange: { type: 'object', description: 'Analysis period' },
      includeComparisons: { type: 'boolean', description: 'Include class/cohort comparisons', default: true },
      metrics: SchemaProps.stringArray({ description: 'Specific metrics to analyze' }),
      dryRun: SchemaProps.boolean({ description: 'Validate without executing' }),
    },
    required: ['learner'],
  },
  outputSchema: EDUCATION_EXTERNAL_OUTPUT_SCHEMA,
  timeoutMs: 60000,
  manifest: { actionLabel: 'Review learner insights' },
  isSkill: true,
  triggers: [
    // OD-28 D1: was `{ kind: 'schedule', cadence: 'daily' }`. The required
    // `learner` input is a selector only a person can supply — no local learner
    // store exists to sweep — so per v7 §0.14 the honest trigger is User.
    {
      kind: 'user',
      phrase_examples: [
        'Check how this learner is progressing',
        'Pull the insight report for learner Sarah Chen',
        'Analyze learner performance in my LMS for this student',
      ],
    },
  ],
});

LEARNER_INSIGHT.domainKnowledge = "Pedagogical frameworks (Bloom's Taxonomy, Spaced Repetition), curriculum design, assessment scoring methods, student engagement metrics";
