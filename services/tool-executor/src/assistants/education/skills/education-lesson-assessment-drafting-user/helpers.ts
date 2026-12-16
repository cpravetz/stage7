// @ts-nocheck
import { validateGeneratedQuiz, normalizeGeneratedQuiz } from './quiz-validation';

export function parseQuizInput(input: any) {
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
  return { subject, grade, topic, quizType, difficulty, standards, objectives, learnerProfile, requestedQuestionCount };
}

export function buildGenerationInput(subject: string, grade: string, topic: string, quizType: string, difficulty: string, requestedQuestionCount: number, standards: any[], objectives: any[], learnerProfile: any, draftId: string) {
  return {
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
    routingSessionId: `education-assessment:${draftId}`,
  };
}

export async function generateQuizAttempt(ctx: any, generationInput: any, requestedQuestionCount: number, quizType: string, subject: string, topic: string, validationIssues: string[], previousResponse: string) {
  const completion = await ctx.delegate('education-assessment-content-generator', {
    ...generationInput,
    ...(previousResponse ? { validationIssues, previousResponse } : {}),
  });
  if (completion?.success !== true) {
    throw new Error(`Assessment content generation failed: ${completion?.error || completion?.status || 'no successful response'}`);
  }
  const quiz = normalizeGeneratedQuiz(
    completion.data && typeof completion.data === 'object' ? completion.data : completion,
  );
  const issues = validateGeneratedQuiz(quiz, requestedQuestionCount, quizType, subject, topic);
  const sourceRequestId = [
    completion?._requestId,
    completion?.requestId,
    completion?.data?._requestId,
    completion?.data?.requestId,
  ].find((value) => typeof value === 'string');
  return { quiz, issues, sourceRequestId };
}

export async function reviewQuiz(ctx: any, subject: string, grade: string, topic: string, quizType: string, questionCount: number, assessment: any, validationIssues: string[], sourceRequestId: string | undefined, routingSessionId: string) {
  const review = await ctx.delegate('education-assessment-content-reviewer', {
    subject,
    grade,
    topic,
    quizType,
    questionCount,
    assessment,
    validationIssues,
    ...(sourceRequestId ? { sourceRequestId } : {}),
    routingSessionId,
  });
  if (review?.success !== true) {
    throw new Error(`Independent assessment review failed: ${review?.error || review?.status || 'no successful response'}`);
  }
  return review.data && typeof review.data === 'object' ? review.data : review;
}

export async function runQuizGeneration(ctx: any, generationInput: any, requestedQuestionCount: number, quizType: string, subject: string, grade: string, topic: string) {
  let generatedQuiz: unknown;
  let validationIssues: string[] = [];
  let previousResponse = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const attemptResult = await generateQuizAttempt(ctx, generationInput, requestedQuestionCount, quizType, subject, topic, validationIssues, previousResponse);
    generatedQuiz = attemptResult.quiz;
    validationIssues = attemptResult.issues;
    const sourceRequestId = attemptResult.sourceRequestId;
    const structuralIssues = validationIssues;
    const reviewData = await reviewQuiz(ctx, subject, grade, topic, quizType, requestedQuestionCount, generatedQuiz, structuralIssues, sourceRequestId, generationInput.routingSessionId);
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
  return generatedQuiz;
}

export function buildQuizRecord(subject: string, grade: string, topic: string, requestedQuestionCount: number, quizType: string, difficulty: string, generatedQuiz: any) {
  return {
    title: `${subject} Quiz: ${topic}`,
    grade,
    subject,
    questionCount: requestedQuestionCount,
    type: quizType,
    difficulty,
    questions: generatedQuiz.questions,
    answerKey: generatedQuiz.answerKey,
    timeLimit: `${Math.ceil(requestedQuestionCount * 1.5)} minutes`,
  };
}
