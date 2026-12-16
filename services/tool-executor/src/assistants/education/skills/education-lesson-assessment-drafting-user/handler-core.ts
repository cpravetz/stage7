// @ts-nocheck
import {
  BLOOM_LEVELS,
  BLOOMS_VERBS,
  ACTIVITY_TEMPLATES,
  MULTIMEDIA_DEFINITIONS,
  DEFAULT_MULTIMEDIA_FALLBACK,
  INTEGRATION_POINTS,
  ACCESSIBILITY_FEATURES,
  SUPPORTED_TASKS,
} from './constants';
import { validateGeneratedQuiz, normalizeGeneratedQuiz } from './quiz-validation';
import { parseFraction, fractionTokens, parseChoiceValue, fractionsEqual, compareFractions, subtractFractions, multiplyFractions, divideFractions, evaluateMultiplyDivide } from './fraction-helpers';

export async function handleLessonPlan(input: Record<string, unknown>, ctx: any, draft: Record<string, unknown>): Promise<Record<string, unknown>> {
  const subject = String(input.subject || '');
  const grade = String(input.grade || '');
  const topic = String(input.topic || '');
  const duration = Number(input.duration || 60);
  const standards = Array.isArray(input.standards) ? input.standards : [];
  const objectives = Array.isArray(input.objectives) ? input.objectives : [];
  const multimedia = Array.isArray(input.multimedia) ? input.multimedia : [];

  const phases = [
    { name: 'Warm-up / Hook', minutes: Math.max(5, Math.floor(duration * 0.1)), description: 'Activate prior knowledge, pose essential question' },
    { name: 'Direct Instruction', minutes: Math.max(10, Math.floor(duration * 0.25)), description: 'Model new concept, think-aloud, guided examples' },
    { name: 'Guided Practice', minutes: Math.max(15, Math.floor(duration * 0.35)), description: 'Students practice with scaffolding, teacher feedback' },
    { name: 'Independent Practice', minutes: Math.max(15, Math.floor(duration * 0.2)), description: 'Students apply independently, differentiation options' },
    { name: 'Closure / Exit Ticket', minutes: Math.max(5, Math.floor(duration * 0.1)), description: 'Check understanding, preview next lesson' },
  ];

  const materials = ['Whiteboard/projector', 'Student notebooks', 'Handouts/worksheets', ...multimedia];
  if (multimedia.length) materials.push(...multimedia.map((m) => `Multimedia: ${m}`));

  draft.lessonPlan = {
    title: `${subject} - ${grade}: ${topic}`,
    grade,
    subject,
    duration: `${duration} minutes`,
    standards,
    objectives: objectives.length ? objectives : BLOOM_LEVELS.slice(0, 3).map((level) => `${BLOOMS_VERBS[level][0].charAt(0).toUpperCase() + BLOOMS_VERBS[level][0].slice(1)} ${topic} (${level})`),
    phases,
    materials,
    differentiation: {
      support: ['Sentence frames', 'Visual aids', 'Peer pairing', 'Chunked instructions'],
      extension: ['Challenge problems', 'Real-world application', 'Peer teaching', 'Creative synthesis'],
    },
    assessment: 'Formative: exit ticket + observation. Summative: aligned quiz/project.',
    homework: `Practice ${topic} with ${input.activityType || 'discussion'} activity`,
    reflection: 'Post-lesson: What worked? What needs adjustment? Student engagement level?',
  };
  return draft;
}

export async function handleQuiz(input: Record<string, unknown>, ctx: any, draft: Record<string, unknown>): Promise<Record<string, unknown>> {
  const subject = String(input.subject || '');
  const grade = String(input.grade || '');
  const topic = String(input.topic || '');
  const quizType = String(input.quizType || 'mixed');
  const difficulty = String(input.difficulty || 'medium');
  const standards = Array.isArray(input.standards) ? input.standards : [];
  const objectives = Array.isArray(input.objectives) ? input.objectives : [];
  const learnerProfile = (input.learnerProfile as Record<string, unknown>) || {};

  const requestedQuestionCount = input.questionCount === undefined ? 10 : Number(input.questionCount);
  if (!Number.isInteger(requestedQuestionCount) || requestedQuestionCount < 1 || requestedQuestionCount > 30) {
    throw new Error('questionCount must be an integer between 1 and 30.');
  }

  const generationInput = {
    task: 'quiz',
    subject,
    grade,
    topic,
    quizType,
    difficulty,
    questionCount: requestedQuestionCount,
    standards,
    objectives,
    learnerProfile,
    routingSessionId: `education-assessment:${draft.id}`,
  };

  let generatedQuiz: unknown;
  let validationIssues: string[] = [];
  let previousResponse = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const completion = await ctx.delegate('education-assessment-content-generator', {
      ...generationInput,
      ...(attempt > 0 ? { validationIssues, previousResponse } : {}),
    });
    if (completion?.success !== true) {
      throw new Error(`Assessment content generation failed: ${completion?.error || completion?.status || 'no successful response'}`);
    }
    generatedQuiz = normalizeGeneratedQuiz(
      completion.data && typeof completion.data === 'object' ? completion.data : completion,
    );
    validationIssues = validateGeneratedQuiz(generatedQuiz, requestedQuestionCount, quizType, subject, topic);
    const sourceRequestId = [
      completion?._requestId,
      completion?.requestId,
      completion?.data?._requestId,
      completion?.data?.requestId,
    ].find((value) => typeof value === 'string');
    const structuralIssues = validationIssues;
    const review = await ctx.delegate('education-assessment-content-reviewer', {
      subject,
      grade,
      topic,
      quizType,
      questionCount: requestedQuestionCount,
      assessment: generatedQuiz,
      validationIssues: structuralIssues,
      ...(sourceRequestId ? { sourceRequestId } : {}),
      routingSessionId: generationInput.routingSessionId,
    });
    if (review?.success !== true) {
      throw new Error(`Independent assessment review failed: ${review?.error || review?.status || 'no successful response'}`);
    }
    const reviewData = review.data && typeof review.data === 'object' ? review.data : review;
    if (
      typeof reviewData.valid !== 'boolean'
      || !Array.isArray(reviewData.issues)
      || !reviewData.issues.every((issue: unknown) => typeof issue === 'string')
    ) {
      throw new Error('Independent assessment review returned an invalid result; the draft was not stored.');
    }
    validationIssues = Array.from(new Set([
      ...structuralIssues,
      ...reviewData.issues,
    ]));
    if (reviewData.valid && validationIssues.length === 0) break;
    if (validationIssues.length === 0) {
      validationIssues = ['The independent reviewer marked the assessment invalid without identifying an issue.'];
    }
    previousResponse = JSON.stringify(generatedQuiz);
  }
  if (validationIssues.length > 0) {
    throw new Error(`Assessment content generator returned an invalid quiz after repair: ${validationIssues.join('; ')}`);
  }

  draft.quiz = {
    title: `${subject} Quiz: ${topic}`,
    grade,
    subject,
    questionCount: requestedQuestionCount,
    type: quizType,
    difficulty,
    questions: (generatedQuiz as Record<string, unknown>).questions,
    answerKey: (generatedQuiz as Record<string, unknown>).answerKey,
    timeLimit: `${Math.ceil(requestedQuestionCount * 1.5)} minutes`,
  };
  return draft;
}

export async function handleActivity(input: Record<string, unknown>, ctx: any, draft: Record<string, unknown>): Promise<Record<string, unknown>> {
  const subject = String(input.subject || '');
  const grade = String(input.grade || '');
  const topic = String(input.topic || '');
  const duration = Number(input.duration || 60);
  const objectives = Array.isArray(input.objectives) ? input.objectives : [];
  const multimedia = Array.isArray(input.multimedia) ? input.multimedia : [];
  const activityType = String(input.activityType || 'discussion');

  const template = ACTIVITY_TEMPLATES[activityType] || ACTIVITY_TEMPLATES.discussion;

  draft.activity = {
    title: `${activityType.charAt(0).toUpperCase() + activityType.slice(1)}: ${topic}`,
    type: activityType,
    subject,
    grade,
    duration: `${Math.floor(duration * 0.6)}-${Math.floor(duration * 0.8)} minutes`,
    objectives: objectives.length ? objectives : [`Engage with ${topic}`, 'Collaborate with peers', 'Demonstrate understanding'],
    materials: ['Activity handout', 'Timer', ...(multimedia.length ? multimedia : ['Whiteboard'])],
    steps: template.steps.map((step, i) => `${i + 1}. ${step}`),
    grouping: template.grouping,
    differentiation: {
      support: ['Graphic organizer', 'Sentence starters', 'Reduced complexity', 'Teacher check-ins'],
      extension: ['Add research component', 'Create extension product', 'Teach a peer', 'Connect to real world'],
    },
    assessment: 'Observation checklist + exit slip',
  };
  return draft;
}

export async function handleContent(input: Record<string, unknown>, ctx: any, draft: Record<string, unknown>): Promise<Record<string, unknown>> {
  const subject = String(input.subject || '');
  const grade = String(input.grade || '');
  const topic = String(input.topic || '');
  const contentFormat = String(input.contentFormat || 'handout');
  const standards = Array.isArray(input.standards) ? input.standards : [];

  draft.content = {
    title: `${subject} Resource: ${topic}`,
    type: 'instructional-material',
    format: contentFormat,
    grade,
    subject,
    sections: [
      'Key Vocabulary (5-7 terms with definitions)',
      'Concept Explanation (clear, grade-appropriate language)',
      'Worked Examples (2-3 with step-by-step)',
      'Practice Problems (5-8, scaffolded difficulty)',
      'Real-World Connection',
      'Self-Check / Answer Key',
    ],
    readability: `Grade ${grade} appropriate (Lexile estimate: ${grade * 100 + 200}L)`,
    standards,
  };
  return draft;
}

export async function handleMultimedia(input: Record<string, unknown>, ctx: any, draft: Record<string, unknown>): Promise<Record<string, unknown>> {
  const subject = String(input.subject || '');
  const grade = String(input.grade || '');
  const topic = String(input.topic || '');
  const multimedia = Array.isArray(input.multimedia) ? input.multimedia : [];

  const mediaPlan: Record<string, unknown>[] = [];
  if (multimedia.includes('video')) mediaPlan.push({ type: 'video', purpose: 'Concept introduction or demonstration', duration: '3-5 min', source: 'Curated or teacher-created' });
  if (multimedia.includes('simulation')) mediaPlan.push({ type: 'simulation', purpose: 'Interactive exploration', tool: 'PhET, Gizmos, or custom', integration: 'Embedded in LMS' });
  if (multimedia.includes('audio')) mediaPlan.push({ type: 'audio', purpose: 'Podcast/reading for accessibility', duration: '5-10 min', use: 'Differentiated instruction' });
  if (multimedia.includes('interactive')) mediaPlan.push({ type: 'interactive', purpose: 'Formative practice', tool: 'Nearpod, Pear Deck, Kahoot', timing: 'During guided practice' });
  if (multimedia.includes('vr-ar')) mediaPlan.push({ type: 'vr-ar', purpose: 'Immersive experience', tool: 'Google Expeditions, CoSpaces', note: 'Requires hardware access' });

  draft.multimediaPlan = {
    topic,
    subject,
    grade,
    media: mediaPlan.length ? mediaPlan : DEFAULT_MULTIMEDIA_FALLBACK,
    integrationPoints: INTEGRATION_POINTS,
    accessibility: ACCESSIBILITY_FEATURES,
  };
  return draft;
}

export async function mainHandler(input: Record<string, unknown>, ctx: any) {
  const task = String(input.task || 'lesson-plan');
  const subject = String(input.subject || '');
  const grade = String(input.grade || '');
  const topic = String(input.topic || '');
  const duration = Number(input.duration || 60);
  const standards = Array.isArray(input.standards) ? input.standards : [];
  const objectives = Array.isArray(input.objectives) ? input.objectives : [];
  const learnerProfile = (input.learnerProfile as Record<string, unknown>) || {};
  const quizType = String(input.quizType || 'mixed');
  const difficulty = String(input.difficulty || 'medium');
  const activityType = String(input.activityType || 'discussion');
  const multimedia = Array.isArray(input.multimedia) ? input.multimedia : [];

  const store = ctx.store.load('drafts', []);

  const draft = { id: 'edu_draft_' + Date.now(), task, subject, grade, topic, duration, standards, objectives, createdAt: new Date().toISOString(), source: 'reasoning' };

  if (task === 'lesson-plan') {
    await handleLessonPlan(input, ctx, draft);
  } else if (task === 'quiz') {
    await handleQuiz(input, ctx, draft);
  } else if (task === 'activity') {
    await handleActivity(input, ctx, draft);
  } else if (task === 'content') {
    await handleContent(input, ctx, draft);
  } else if (task === 'multimedia') {
    await handleMultimedia(input, ctx, draft);
  } else {
    return {
      success: false,
      status: 'error',
      data: null,
      error: `Unsupported task: ${task}. Expected one of ${SUPPORTED_TASKS.join(', ')}.`,
      present: [
        ctx.render.text('notice', 'Unsupported task', `Cannot draft "${task}". Expected one of: ${SUPPORTED_TASKS.join(', ')}.`),
      ],
    };
  }

  store.push(draft);
  ctx.store.save('drafts', store);
  return {
    success: true,
    data: { draft },
    present: [
      ctx.render.text('report', 'Drafted ' + task, [
        'Task: ' + task,
        'Subject: ' + (subject || '(unspecified)'),
        'Grade: ' + (grade || '(unspecified)'),
        'Topic: ' + (topic || '(unspecified)'),
        '',
        'Draft stored at: ' + ctx.store.getFilePath('drafts'),
        'This draft requires teacher review before use.',
      ]),
    ],
  };
}
