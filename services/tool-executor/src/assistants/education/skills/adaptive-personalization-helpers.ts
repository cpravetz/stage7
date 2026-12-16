// @ts-nocheck

export const STYLE_ADAPTATIONS = {
  visual: { content: ['Diagrams, charts, color-coding, mind maps', 'Video demos, visual anchors'], process: ['Graphic organizers for note-taking', 'Visual schedules'], product: ['Infographics, posters, slides'] },
  auditory: { content: ['Podcasts, read-alouds, verbal explanations'], process: ['Think-pair-share, discussions', 'Audio recordings of lessons'], product: ['Oral presentations, podcasts, debates'] },
  kinesthetic: { content: ['Manipulatives, models, movement breaks'], process: ['Station rotations, labs, simulations'], product: ['Built models, acted scenarios, coded projects'] },
  reading: { content: ['Annotated texts, guided notes, summaries'], process: ['Close reading, written reflections'], product: ['Essays, journals, written explanations'] },
  multimodal: { content: ['Mix of all modalities'], process: ['Choice in how to learn'], product: ['Choice in how to demonstrate'] },
};

export function parseInsight(insightData: any) {
  return {
    learningStyle: insightData.learningStyle || 'multimodal',
    performanceLevel: insightData.performanceLevel || 'on-track',
    progressRate: insightData.progressRate || 'steady',
    motivationLevel: insightData.motivationLevel || 'moderate',
    engagementScore: insightData.engagementScore || 50,
    riskFlags: insightData.riskFlags || [],
  };
}

export function buildAdaptations(insight: any) {
  const adaptations = {
    pacing: [],
    content: [],
    process: [],
    product: [],
    environment: [],
    engagement: [],
  };

  if (insight.performanceLevel === 'below' || insight.riskFlags.includes('academic-struggle')) {
    adaptations.pacing.push('Slow pace: pre-teach vocabulary, chunk instruction, increase guided practice');
    adaptations.content.push('Scaffolded materials: graphic organizers, sentence frames, worked examples');
    adaptations.process.push('More frequent check-ins, explicit modeling, step-by-step directions');
    adaptations.product.push('Alternative assessments: oral response, visual representation, reduced scope');
  }

  if (insight.performanceLevel === 'above') {
    adaptations.pacing.push('Accelerate: compact curriculum, offer extension menus, independent inquiry');
    adaptations.content.push('Enrichment: advanced texts, cross-curricular connections, real-world problems');
    adaptations.process.push('Self-directed learning, peer teaching, flexible grouping');
    adaptations.product.push('Choice boards, creative synthesis, portfolio artifacts');
  }

  const styleAdapt = STYLE_ADAPTATIONS[insight.learningStyle] || STYLE_ADAPTATIONS.multimodal;
  adaptations.content.push(...styleAdapt.content);
  adaptations.process.push(...styleAdapt.process);
  adaptations.product.push(...styleAdapt.product);

  if (insight.motivationLevel === 'low' || insight.engagementScore < 40) {
    adaptations.engagement.push('Gamification: points, badges, progress bars');
    adaptations.engagement.push('Relevance: connect to interests, real-world applications');
    adaptations.engagement.push('Autonomy: choice in topics, products, partners');
    adaptations.engagement.push('Relationship: mentor check-ins, peer buddies, family contact');
  }

  if (insight.progressRate === 'slow') {
    adaptations.pacing.push('Mastery-based: require 80% before advancing, spiral review');
    adaptations.process.push('Intervention blocks, targeted skill practice, progress monitoring weekly');
  }

  return adaptations;
}

export function buildRecommendations(adaptations: any) {
  return {
    immediate: adaptations.pacing.slice(0, 2).concat(adaptations.content.slice(0, 2)),
    shortTerm: adaptations.process.slice(0, 2).concat(adaptations.engagement.slice(0, 2)),
    longTerm: adaptations.product.slice(0, 2).concat(adaptations.environment.slice(0, 2)),
    monitoring: ['Weekly progress check on target skills', 'Bi-weekly engagement survey', 'Monthly learning style re-assessment'],
  };
}

export function buildAdaptationAndSummary(learner: string, insight: any, adaptations: any, recommendations: any) {
  const insightSummary = { learningStyle: insight.learningStyle, performanceLevel: insight.performanceLevel, progressRate: insight.progressRate, motivationLevel: insight.motivationLevel, engagementScore: insight.engagementScore, riskFlags: insight.riskFlags };
  const rationale = 'Based on ' + insight.learningStyle + ' learning style, ' + insight.performanceLevel + ' performance, ' + insight.motivationLevel + ' motivation. ' + (insight.riskFlags.length ? 'Risk flags: ' + insight.riskFlags.join(', ') : 'No risk flags.');
  const adaptation = {
    learner,
    timestamp: new Date().toISOString(),
    insightSummary,
    adaptations,
    recommendations,
    rationale,
    teacherNotes: 'Review with learner, co-create 1-2 goals, schedule follow-up in 2 weeks.',
  };
  return { adaptation, insightSummary };
}
