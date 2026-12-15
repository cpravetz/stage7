// @ts-nocheck

export function parseScheduledInput(ctx: any, input: any) {
  const courseIds = Array.isArray(ctx.config?.courseId) ? (ctx.config!.courseId as unknown[]).map(String) : [];
  const gradeLevels = Array.isArray(ctx.config?.gradeLevels) ? (ctx.config!.gradeLevels as unknown[]).map(String) : [];
  const cadence = typeof ctx.config?.cadence === 'string' ? ctx.config.cadence : null;
  const runReason = typeof input?.runReason === 'string' ? input.runReason : 'schedule';
  return { courseIds, gradeLevels, cadence, runReason };
}

export function buildDraftRecord(courseId: string, course: any, grade: string, runReason: string) {
  return {
    id: `draft_${courseId}_${Date.now()}`,
    courseId,
    task: 'quiz',
    subject: course.subject ?? '',
    grade,
    topic: course.topic ?? course.title ?? '',
    source: 'scheduled-sweep',
    runReason,
    createdAt: new Date().toISOString(),
    requiresTeacherReview: true,
  };
}

export function processCourse(courseId: string, ctx: any, existingCourseIds: Set<string>, gradeLevels: string[], runReason: string, drafts: any[]) {
  const course = ctx.store.load(courseId, null);
  if (!course) return { kind: 'outOfScope', courseId };
  const grade = String(course.grade ?? course.gradeLevel ?? '');
  if (gradeLevels.length && grade && !gradeLevels.includes(grade)) return { kind: 'outOfScope', courseId };
  if (existingCourseIds.has(courseId)) return { kind: 'alreadyCovered', courseId };
  const record = buildDraftRecord(courseId, course, grade, runReason);
  drafts.push(record);
  return { kind: 'gap', courseId, draftId: record.id };
}

export function buildSummary(runReason: any, cadence: any, gradeLevels: string[], courseIds: string[], inScope: string[], outOfScope: string[], alreadyCovered: string[], drafted: any[]) {
  return {
    runReason,
    cadence,
    gradeLevels,
    configuredCourses: courseIds.length,
    inScope: inScope.length,
    outOfScope,
    alreadyCovered,
    gapsFilled: drafted.length,
    drafted,
  };
}
