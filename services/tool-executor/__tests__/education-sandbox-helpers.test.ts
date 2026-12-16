import { runInNewContext } from 'vm';
import { Tool } from '../src/types';
import { LESSON_ASSESSMENT_DRAFTING_SCHEDULED } from '../src/assistants/education/skills/education-lesson-assessment-drafting-scheduled';
import { ADAPTIVE_PERSONALIZATION } from '../src/assistants/education/skills/adaptive-personalization';

async function run(tool: Tool, input: object, config: object, records: Record<string, any>) {
  let result: any;
  const ctx = {
    store: {
      load: (key: string, fallback: any) => records[key] ?? fallback,
      save: (key: string, value: any) => { records[key] = value; },
    },
    emit: {
      success: (value: any) => { result = value; },
      failure: (error: unknown) => { throw error; },
    },
    render: { text: (id: string, title: string, body: string) => ({ id, title, kind: 'text', body }) },
  };
  await runInNewContext((tool.manifest as any).sourceCode, {
    require: () => ({ context: () => ctx }),
    __tool_input: input,
    __skill_config: config,
  });
  return result;
}

describe('education skill sandbox helpers', () => {
  it('sweeps configured courses, stores drafts, and recognizes a previously drafted course', async () => {
    const records: Record<string, any> = {
      drafts: [{ id: 'existing', courseId: 'covered' }],
      covered: { grade: '5' },
      gap: { gradeLevel: '5', subject: 'Math', title: 'Fractions' },
      outside: { grade: '6' },
    };
    const config = { courseId: ['covered', 'gap', 'outside', 'missing'], gradeLevels: ['5'], cadence: 'weekly' };
    const first = await run(LESSON_ASSESSMENT_DRAFTING_SCHEDULED, { runReason: 'manual' }, config, records);
    expect(first.data).toMatchObject({
      runReason: 'manual', cadence: 'weekly', configuredCourses: 4, inScope: 1,
      outOfScope: ['outside', 'missing'], alreadyCovered: ['covered'], gapsFilled: 1,
    });
    expect(records.drafts[1]).toMatchObject({
      courseId: 'gap', grade: '5', subject: 'Math', topic: 'Fractions',
      source: 'scheduled-sweep', runReason: 'manual', requiresTeacherReview: true,
    });
    const second = await run(LESSON_ASSESSMENT_DRAFTING_SCHEDULED, {}, config, records);
    expect(second.data.gapsFilled).toBe(0);
    expect(second.data.alreadyCovered).toEqual(['covered', 'gap']);
    expect(records.drafts).toHaveLength(2);
  });

  it('uses style-specific adaptations and persists recommendations, with multimodal fallback', async () => {
    const records: Record<string, any> = {};
    const visual = await run(ADAPTIVE_PERSONALIZATION, {
      learner: 'student-1',
      insightData: { learningStyle: 'visual', performanceLevel: 'below', motivationLevel: 'low', progressRate: 'slow' },
    }, {}, records);
    expect(visual.data.adaptations.content).toContain('Diagrams, charts, color-coding, mind maps');
    expect(visual.data.adaptations.pacing).toHaveLength(2);
    expect(visual.data.adaptations.engagement).toHaveLength(4);
    expect(records.adaptations[0]).toMatchObject({
      learner: 'student-1', insightSummary: { learningStyle: 'visual' }, recommendations: visual.data.recommendations,
    });
    const fallback = await run(ADAPTIVE_PERSONALIZATION, {
      learner: 'student-2', insightData: { learningStyle: 'unknown' },
    }, {}, records);
    expect(fallback.data.adaptations.content).toContain('Mix of all modalities');
    expect(records.adaptations).toHaveLength(2);
  });
});
