import { Tool, SchemaRecord } from '../../../types';
import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import { careerResultSchema } from '../career-contract';
import { serializePreamble } from '../../../adk/code-skill-factory/preamble-serializer';

const CAREER_WRAPPER_CONFIG_SCHEMA: SchemaRecord = { type: 'object', properties: {} };

const INTERVIEW_PRACTICE_MOCK_INTERVIEWER_INPUT = {
  type: 'object',
  properties: {
    stage: { type: 'string', enum: ['phone_screen', 'technical', 'onsite', 'final'], description: 'Interview stage' },
    targetRole: { type: 'string', description: 'Target role title', 'x-referenceSource': 'career-job-discovery-fit-ranking', 'x-referenceValueField': 'title', 'x-referenceLabel': 'your job search results' },
    company: { type: 'string', description: 'Target company name', 'x-referenceSource': 'career-job-discovery-fit-ranking', 'x-referenceValueField': 'company', 'x-referenceLabel': 'your job search results' },
  },
};

function buildNotConnectedLines(role: string, company: string, stage: string) {
  return [
    'Mock Interview Preparation (limited guidance)',
    '===================================',
    '',
    'Role: ' + (role || '(not specified)'),
    'Company: ' + (company || '(not specified)'),
    'Stage: ' + (stage || 'general'),
    '',
    'The AI interview prep assistant is not available. Below is a list of topics to review:',
    '- Company research: mission, values, recent news',
    '- Role responsibilities: match your experience to key requirements',
    '- Behavioral questions: use the STAR format (Situation, Task, Action, Result)',
    '- Technical questions: review core concepts for the role',
    '- Questions to ask: prepare 2-3 thoughtful questions about the team and role',
  ];
}

async function tryGetPipelineRole(ctx: any, skillBudgetMs: number): Promise<string> {
  let pipelineTimer: any = null;
  const timeout = new Promise((r) => { pipelineTimer = setTimeout(() => r(null), skillBudgetMs / 2); });
  try {
    const pipeline: any = await Promise.race([ctx.delegate('career-pipeline-report', {}), timeout]);
    if (pipeline && typeof pipeline === 'object' && pipeline.success && pipeline.data) {
      const pipelineData = pipeline.data;
      if (Array.isArray(pipelineData.tracking) && pipelineData.tracking.length) {
        const entry = pipelineData.tracking[0];
        return entry.title || entry.role || '';
      }
    }
  } catch (error) {
    console.warn('Unable to retrieve a role from the career pipeline:', error);
  } finally {
    if (pipelineTimer) clearTimeout(pipelineTimer);
  }
  return '';
}

async function tryGetInterviewPrep(ctx: any, effectiveRole: string, company: string, stage: string | undefined, skillBudgetMs: number): Promise<any> {
  let prepTimer: any = null;
  try {
    const timeout = new Promise((r) => { prepTimer = setTimeout(() => r(null), skillBudgetMs); });
    return await Promise.race([
      ctx.delegate('career-interview-prep', { targetRole: effectiveRole, company: company, stage: stage }),
      timeout,
    ]);
  } catch (e) {
    return null;
  } finally {
    if (prepTimer) clearTimeout(prepTimer);
  }
}

function buildNotConnectedResult(ctx: any, role: string, company: string, stage: string, errorMsg: string) {
  return {
    success: false,
    status: 'not-connected',
    data: null,
    error: errorMsg + ' — interview preparation assistant is not configured',
    present: [ctx.render.text('session', 'Mock Interview Session', buildNotConnectedLines(role, company, stage))],
  };
}

function buildNoPracticeDataResult(ctx: any, role: string) {
  return {
    success: false,
    status: 'not-connected',
    data: null,
    error: 'Interview preparation returned no usable practice data',
    present: [ctx.render.text('error', 'No Practice Data', 'The interview prep tool returned no practice material for ' + (role || 'the requested role') + '.')],
  };
}

function buildSessionBody(role: string, company: string, stage: string, summary: string, questions: any) {
  const body: string[] = [
    'Mock Interview Prep',
    '================',
    '',
    'Role: ' + (role || '(not specified)'),
    'Company: ' + (company || '(not specified)'),
    'Stage: ' + (stage || 'general'),
    '',
  ];
  if (summary) body.push(summary);
  if (questions) {
    body.push('');
    body.push('Key Questions to Practice:');
    if (Array.isArray(questions)) {
      questions.forEach(function (q: any) { body.push('- ' + q); });
    } else {
      body.push(String(questions));
    }
  }
  return body;
}

const INTERVIEW_PRACTICE_MOCK_INTERVIEWER = createDeclarativeCodeSkill({
  id: 'career-interview-practice-mock-interviewer',
  name: 'Interview Practice & Mock Interviewer',
  description: 'Runs interactive mock interviews using role/company battlecards, records performance, and produces actionable coaching notes. Delegates to career-interview-prep. Reports not-connected when no interview context is available.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: INTERVIEW_PRACTICE_MOCK_INTERVIEWER_INPUT,
  outputSchema: careerResultSchema('Mock interview session data with practice material and session ID'),
  manifest: {
    configSchema: CAREER_WRAPPER_CONFIG_SCHEMA,
    actionLabel: 'Start mock interview',
    timeoutMs: 40000,
  },
  triggers: [
    { kind: 'user', phrase_examples: ['Mock interview me', 'Practice for this interview', 'Run a mock session'] },
  ],
  domainKnowledge: 'Career coaching, job search strategy, resume and cover letter optimization, interview preparation, compensation negotiation',
  isSkill: true,
  preamble: serializePreamble([
    buildNotConnectedLines,
    tryGetPipelineRole,
    tryGetInterviewPrep,
    buildNotConnectedResult,
    buildNoPracticeDataResult,
    buildSessionBody,
  ]),
  handler: async function (input, ctx) {
    const role = input.targetRole || '';
    const company = input.company || '';
    const NL = '\n';
    const SKILL_BUDGET_MS = 30000;

    let pipelineJobTitle = '';
    if (!role) {
      pipelineJobTitle = await tryGetPipelineRole(ctx, SKILL_BUDGET_MS);
    }
    const effectiveRole = role || pipelineJobTitle || '';

    const result = await tryGetInterviewPrep(ctx, effectiveRole, company, input.stage, SKILL_BUDGET_MS);

    if (!result || result.success === false || result.error) {
      return buildNotConnectedResult(ctx, role, company, input.stage || 'general', result && result.error ? String(result.error) : 'Interview preparation assistant is not configured');
    }

    const practiceData = result.data && typeof result.data === 'object' ? result.data : result;
    if (!practiceData || (!practiceData.summary && !practiceData.questions && !practiceData.answers && !practiceData.script && !practiceData.rationale)) {
      return buildNoPracticeDataResult(ctx, role);
    }

    const summary = practiceData.summary || (Array.isArray(practiceData.questions) ? practiceData.questions.join(NL) : '');
    const body = buildSessionBody(role, company, input.stage || 'general', summary, practiceData.questions);

    return {
      success: true,
      status: 'ok',
      data: {
        interviewPrep: practiceData,
        delegatedTo: 'career-interview-prep',
        mockSessionId: 'mock_' + Date.now(),
        targetRole: role,
        company: company,
        stage: input.stage,
        generatedAt: new Date().toISOString(),
      },
      present: [ctx.render.text('session', 'Mock Interview Session', body)],
    };
  },
});
INTERVIEW_PRACTICE_MOCK_INTERVIEWER.configSchema = INTERVIEW_PRACTICE_MOCK_INTERVIEWER.manifest.configSchema as SchemaRecord;

export { INTERVIEW_PRACTICE_MOCK_INTERVIEWER };