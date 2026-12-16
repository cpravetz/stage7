// @ts-nocheck

import { Tool, SchemaRecord } from '../../../types';
import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import { serPreambleData, serializePreamble } from '../../../adk/code-skill-factory/preamble-serializer';
import { STYLE_ADAPTATIONS, parseInsight, buildAdaptations, buildRecommendations, buildAdaptationAndSummary } from './adaptive-personalization-helpers';

export const ADAPTIVE_PERSONALIZATION = createDeclarativeCodeSkill({
  id: 'education-adaptive-personalization',
  name: 'Personalised Learning Plan',
  description: 'Recommend instructional adaptations and engagement strategies based on Learner Insight output. Reasoning-only: consumes learner analytics to suggest differentiation, pacing, and interventions.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: {
    type: 'object',
    properties: {
      learner: SchemaProps.text({ description: 'Select learner' }),
      insightData: { type: 'object', description: 'Output from Learner Insight skill: learningStyle, performanceLevel, progressRate, motivationLevel, engagementScore, riskFlags' },
      courseContext: { type: 'object', description: 'Course info: subject, grade, current unit, upcoming assessments' },
      teacherGoals: SchemaProps.stringArray({ description: 'Teacher priorities for this learner' }),
    },
      required: ['learner'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      success: { type: 'boolean', description: 'Whether personalized recommendations were generated and stored' },
      data: { type: 'object', description: 'Tiered pacing, content, process, product, and engagement adaptations' },
      error: { type: 'string', description: 'Validation or adaptation error when unsuccessful' },
    },
    required: ['success'],
  },
  isSkill: true,
  domainKnowledge: 'Adaptive learning theory, differentiated instruction, formative assessment, learner analytics',
  triggers: [
    // User, not Event: the Skill blocks when the learner is absent, so no wired
    // learner-insight edge can drive it -- a person has to ask.
    { kind: 'user', phrase_examples: ['Personalize a learning path for this learner', 'Adapt these materials for a struggling student', 'Build a differentiated lesson plan'] },
  ],
  manifest: {},
  preamble: serPreambleData('STYLE_ADAPTATIONS', STYLE_ADAPTATIONS) + '\n' +
    serializePreamble([parseInsight, buildAdaptations, buildRecommendations, buildAdaptationAndSummary]),
  handler: async function handler(input, ctx) {
    const learner = input.learner || '';
    const insightData = input.insightData || {};
    const courseContext = input.courseContext || {};
    const teacherGoals = input.teacherGoals || [];
    const store = ctx.store.load('adaptations', []);
    if (!learner) {
      return;
    }
    const insight = parseInsight(insightData);
    const adaptations = buildAdaptations(insight);
    const recommendations = buildRecommendations(adaptations);
    const { adaptation, insightSummary } = buildAdaptationAndSummary(learner, insight, adaptations, recommendations);
    store.push(adaptation);
    ctx.store.save('adaptations', store);
    return { success: true, data: { adaptations, recommendations, insightSummary, learner, timestamp: new Date().toISOString() } };
  }
  });
