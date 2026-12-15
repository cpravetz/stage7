import {
  ALL,
  Case,
  PERSIST_ENV,
  CASES,
  GLOBAL_STORE,
  RUN_USER_ID,
  runRoot,
  TEST_ROOT,
  seed,
  shim,
  generatedQuizResponse,
  generatedQuizWithoutPointsResponse,
  teacherVersionAnswerKeyResponse,
  quizReviewResponse,
  incorrectShortAnswerQuizResponse,
  mathematicallyIncorrectFractionsQuizResponse,
  ambiguousFractionChoicesQuizResponse,
  execute,
} from './helpers/skillRuntimeFixtures';

describe('Split Skills produce real output when executed (quiz generation)', () => {
  it('generates a complete quiz with contiguous numbering and a matching answer key', async () => {
    const quizCase = CASES.find((c) => c.id === 'education-lesson-assessment-drafting-user')!;
    const { raw, outputSchemaIssues } = await execute(quizCase);
    const envelope = JSON.parse(raw!) as {
      success: boolean;
      error?: string | null;
      data: { draft: { quiz: { questionCount: number; questions: Array<{ number: number; type: string; stem: string; choices?: unknown[] }>; answerKey: Array<{ number: number; answer: string; rationale: string }> } } };
    };
    const quiz = envelope.data.draft.quiz;

    expect(envelope.success).toBe(true);
    expect(envelope.error).toBeUndefined();
    expect(outputSchemaIssues ?? []).toEqual([]);
    expect(quiz.questions).toHaveLength(10);
    expect(quiz.questions.map((question) => question.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const placeholderPattern = /\.\.\.|\[[^\]]+\]|\b(?:placeholder|todo|tbd)\b|\bavailable in (?:the )?teacher (?:version|key)\b|\bsee (?:the )?teacher(?:'s)? (?:version|key)\b|\bprovided separately\b/i;
    expect(quiz.questions.every((question) => !placeholderPattern.test(question.stem))).toBe(true);
    expect(quiz.answerKey).toHaveLength(10);
    expect(quiz.answerKey.map((entry) => entry.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(quiz.answerKey.every((entry) =>
      entry.answer.trim()
      && entry.rationale.trim()
      && !placeholderPattern.test(entry.answer)
      && !placeholderPattern.test(entry.rationale),
    )).toBe(true);
    for (const [index, question] of quiz.questions.entries()) {
      if (question.type !== 'multiple-choice') continue;
      const choices = question.choices as Array<{ label: string; text: string }>;
      expect(choices.map((choice) => choice.label)).toEqual(['A', 'B', 'C', 'D']);
      expect(new Set(choices.map((choice) => choice.text.trim().toLowerCase())).size).toBe(4);
      expect(choices.map((choice) => choice.label)).toContain(quiz.answerKey[index]?.answer);
    }
  });

  it('assigns the default one-point value when generated questions omit points', async () => {
    const quizCase = CASES.find((c) => c.id === 'education-lesson-assessment-drafting-user')!;
    const { raw } = await execute({
      ...quizCase,
      input: { ...quizCase.input, questionCount: 2 },
      brainResponses: [
        generatedQuizWithoutPointsResponse(2),
        quizReviewResponse(true),
      ],
    });
    const envelope = JSON.parse(raw!) as {
      success: boolean;
      data: { draft: { quiz: { questions: Array<{ points: number }> } } };
    };

    expect(envelope.success).toBe(true);
    expect(envelope.data.draft.quiz.questions.map((question) => question.points)).toEqual([1, 1]);
  });

  it('repairs an incomplete teacher-version answer key before storing the quiz', async () => {
    const quizCase = CASES.find((c) => c.id === 'education-lesson-assessment-drafting-user')!;
    const { raw, outputSchemaIssues } = await execute({
      ...quizCase,
      brainResponses: [
        teacherVersionAnswerKeyResponse(10),
        generatedQuizResponse(10),
        quizReviewResponse(true),
      ],
    });
    const envelope = JSON.parse(raw!) as {
      success: boolean;
      data: { draft: { quiz: { answerKey: Array<{ answer: string }> } } };
    };

    expect(envelope.success).toBe(true);
    expect(envelope.data.draft.quiz.answerKey[0]?.answer).toBe('B');
    expect(outputSchemaIssues ?? []).toEqual([]);
  });

  it('repairs an answer-key error reported by the independent reviewer before storing the quiz', async () => {
    const quizCase = CASES.find((c) => c.id === 'education-lesson-assessment-drafting-user')!;
    const { raw, outputSchemaIssues } = await execute({
      ...quizCase,
      input: { ...quizCase.input, questionCount: 5 },
      brainResponses: [
        incorrectShortAnswerQuizResponse(5),
        quizReviewResponse(false, ['Question 2: the short-answer key does not provide the requested explanation.']),
        generatedQuizResponse(5),
        quizReviewResponse(true),
      ],
    });
    const envelope = JSON.parse(raw!) as {
      success: boolean;
      data: { draft: { quiz: { answerKey: Array<{ answer: string }> } } };
    };

    expect(envelope.success).toBe(true);
    expect(envelope.data.draft.quiz.answerKey[0]?.answer).toBe('B');
    expect(outputSchemaIssues ?? []).toEqual([]);
  });

  it('repairs incorrect fraction arithmetic and answer-key reasoning before review', async () => {
    const quizCase = CASES.find((c) => c.id === 'education-lesson-assessment-drafting-user')!;
    const { raw, outputSchemaIssues } = await execute({
      ...quizCase,
      input: {
        ...quizCase.input,
        topic: 'Adding and comparing fractions with unlike denominators',
        questionCount: 4,
      },
      brainResponses: [
        mathematicallyIncorrectFractionsQuizResponse(),
        generatedQuizResponse(4),
        quizReviewResponse(true),
      ],
    });
    const envelope = JSON.parse(raw!) as {
      success: boolean;
      data: { draft: { quiz: { answerKey: Array<{ answer: string }> } } };
    };

    expect(envelope.success).toBe(true);
    expect(envelope.data.draft.quiz.answerKey).toHaveLength(4);
    expect(outputSchemaIssues ?? []).toEqual([]);
  });

  it('repairs ambiguous fraction choices and false multiplication reasoning before review', async () => {
    const quizCase = CASES.find((c) => c.id === 'education-lesson-assessment-drafting-user')!;
    const { raw, outputSchemaIssues } = await execute({
      ...quizCase,
      input: {
        ...quizCase.input,
        topic: 'Fractions',
        quizType: 'multiple-choice',
        questionCount: 4,
      },
      brainResponses: [
        ambiguousFractionChoicesQuizResponse(false),
        ambiguousFractionChoicesQuizResponse(true),
        quizReviewResponse(true),
      ],
    });
    const envelope = JSON.parse(raw!) as {
      success: boolean;
      data: { draft: { quiz: { answerKey: Array<{ answer: string }> } } };
    };

    expect(envelope.success).toBe(true);
    expect(envelope.data.draft.quiz.answerKey.map((entry) => entry.answer)).toEqual(['A', 'B', 'A', 'A']);
    expect(outputSchemaIssues ?? []).toEqual([]);
  });

  it('returns a schema-valid failed envelope when a math quiz remains incorrect after repair', async () => {
    const quizCase = CASES.find((c) => c.id === 'education-lesson-assessment-drafting-user')!;
    const { raw, outputSchemaIssues } = await execute({
      ...quizCase,
      input: {
        ...quizCase.input,
        topic: 'Fractions',
        quizType: 'multiple-choice',
        questionCount: 4,
      },
      brainResponses: [
        ambiguousFractionChoicesQuizResponse(false),
        ambiguousFractionChoicesQuizResponse(false),
      ],
    });
    const envelope = JSON.parse(raw!) as { success: boolean; data: unknown; error: string };

    expect(envelope.success).toBe(false);
    expect(envelope.data).toBeNull();
    expect(envelope.error).toContain('returned an invalid quiz after repair');
    expect(outputSchemaIssues ?? []).toEqual([]);
  });
});
