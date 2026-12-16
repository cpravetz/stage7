import { Tool, SchemaRecord } from '../../../types';
import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import { careerResultSchema } from '../career-contract';
import { CAREER_DELEGATION_WITH_BRAIN_PREAMBLE } from './career-delegation-preamble';
import { serializePreamble } from '../../../adk/code-skill-factory/preamble-serializer';
import {
  CAREER_WRAPPER_CONFIG_SCHEMA,
  buildCareerPayload,
  NOT_CONNECTED_BODY,
  NOT_CONNECTED_ERROR,
  buildNotConnectedResult,
  buildEmitAndExit,
  getSkillBudgetMs,
  getDelegatedTimeoutMs,
  getBrainBase,
  buildCallBrain,
  buildResolveTopic,
  cleanAndSplitQuestions,
  cleanAndSplitProse,
  extractQuestionsFromPayload,
  extractNegotiationFromPayload,
} from './career-helpers';

declare function unwrapDelegated(res: any): any;
declare function cleanDelegatedText(text: any): string | null;
declare function delegatedText(payload: any): string | null;
declare function withDeadline(promise: any, ms: any): Promise<any>;
declare function resolveCareerTopic(args: any): Promise<{ via: 'delegated' | 'brain'; payload: any; text: string } | null>;
declare function callCareerBrain(args: any): Promise<any>;

const INTERVIEW_COMPENSATION_BATTLECARD_INPUT = {
  type: 'object',
  properties: {
    company: { type: 'string', description: 'Company you are interviewing with', title: 'Company', order: 1, hint: 'The company you are interviewing with' },
    targetRole: { type: 'string', description: 'Target role title', title: 'Target Role', order: 2, hint: 'The role you are interviewing for', 'x-referenceSource': 'career-job-discovery-fit-ranking', 'x-referenceValueField': 'title', 'x-referenceLabel': 'your job search results' },
  },
  required: [],
};

const INTERVIEW_COMPENSATION_BATTLECARD = createDeclarativeCodeSkill({
  id: 'career-interview-compensation-battlecard-creator',
  name: 'Interview & Negotiation Prep',
  description: 'Generates a tailored interview Q&A briefing and a compensation negotiation script for a specific company. Delegates to career-interview-prep and career-advisory where available.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: INTERVIEW_COMPENSATION_BATTLECARD_INPUT,
  outputSchema: careerResultSchema('Interview briefing with questions and negotiation guide, derived from inputs'),
  triggers: [
    { kind: 'user', phrase_examples: ['Prepare me for this interview', 'Interview prep checklist', 'Compensation negotiation script'] },
  ],
  domainKnowledge: 'Career coaching, job search strategy, resume and cover letter optimization, interview preparation, compensation negotiation',
  isSkill: true,
  preamble: CAREER_DELEGATION_WITH_BRAIN_PREAMBLE
    + '\nconst NOT_CONNECTED_BODY = ' + JSON.stringify(NOT_CONNECTED_BODY) + ';'
    + '\nconst NOT_CONNECTED_ERROR = ' + JSON.stringify(NOT_CONNECTED_ERROR) + ';\n'
    + serializePreamble([
      buildCareerPayload,
      buildNotConnectedResult,
      buildEmitAndExit,
      getSkillBudgetMs,
      getDelegatedTimeoutMs,
      getBrainBase,
      buildCallBrain,
      buildResolveTopic,
      extractQuestionsFromPayload,
      extractNegotiationFromPayload,
    ]),
  manifest: {
    lowerOrderTools: ['career-interview-prep', 'career-advisory'],
    configSchema: CAREER_WRAPPER_CONFIG_SCHEMA,
    actionLabel: 'Create interview briefing',
    timeoutMs: 960000
  },
  handler: async function handler(input, ctx) {
    const role = input.targetRole || '';
    const company = input.company || '';
    const NL = '\n';
    const SKILL_BUDGET_MS = getSkillBudgetMs(ctx);
    const DELEGATED_TIMEOUT_MS = getDelegatedTimeoutMs(ctx);
    let settled = { current: false };

    const emitAndExit = buildEmitAndExit(settled);

    const brainBase = getBrainBase(ctx);
    const callBrain = buildCallBrain(ctx);
    const resolveTopic = buildResolveTopic(ctx, callBrain, DELEGATED_TIMEOUT_MS);

    const work = (async function () {
      const delegatedTo: string[] = [];
      const coverage: string[] = [];
      const missing: string[] = [];
      const brainBacked: string[] = [];

      let questions: string[] = [];
      let negotiation: string | null = null;
      let sourceNote: string | null = null;

      if (role || company) {
        const brainPrompt = 'Generate 5-7 interview questions for a ' + (role || 'role') + ' position' + (company ? ' at ' + company : '') + '. Focus on the specific challenges, culture, and role expectations. Format as a plain list.';
        const negoPrompt = 'Generate compensation negotiation advice for a ' + (role || 'role') + ' position' + (company ? ' at ' + company : '') + '. Include market rate context, what to negotiate beyond base salary, and key tactics.';

        function brainPrepPayload(t: any) {
          if (!t) return null;
          const cleaned = cleanDelegatedText(t);
          return cleaned ? { summary: cleaned, questions: cleaned.split('\n').filter(function (l: string) { return l.trim().length > 0; }) } : null;
        }
        function brainProsePayload(t: any) {
          return t ? { summary: t } : null;
        }

        const [prepResult, advisoryResult] = await Promise.all([
          resolveTopic('career-interview-prep', { targetRole: role, company: company }, brainPrompt, brainPrepPayload),
          resolveTopic('career-advisory', { question: 'Generate compensation negotiation points for a ' + (role || 'role') + ' position at ' + (company || 'the company'), targetRole: role, company: company }, negoPrompt, brainProsePayload),
        ]);

        if (prepResult) {
          if (prepResult.via === 'delegated') delegatedTo.push('career-interview-prep');
          else brainBacked.push('interview-prep');
          coverage.push('interview-prep');
          const d = prepResult.payload;
          questions = extractQuestionsFromPayload(d);
        } else {
          missing.push('interview-prep');
        }

        if (advisoryResult) {
          if (advisoryResult.via === 'delegated') delegatedTo.push('career-advisory');
          else brainBacked.push('negotiation-advice');
          coverage.push('negotiation-advice');
          negotiation = extractNegotiationFromPayload(advisoryResult.payload);
        } else {
          missing.push('negotiation-advice');
        }

        if (brainBacked.length) {
          sourceNote = 'Generated via direct brain call (' + brainBacked.join(', ') + ').';
        }
      }

      if (!questions.length && !negotiation) {
        return buildNotConnectedResult();
      }

      const briefing = {
        company: company,
        targetRole: role,
        questions: typeof questions === 'string' ? [questions] : questions,
        negotiation: negotiation ? String(negotiation) : null,
        generatedAt: new Date().toISOString(),
        delegatedTo,
        coverage,
        missing,
        sourceNote,
      };

      const present = [];
      present.push({ id: 'interview-questions', title: 'Interview Questions', kind: 'text', body: (typeof questions === 'string' ? questions : questions.map(function (q: any) { return '- ' + q; }).join(NL)) || '(No questions available.)' });
      if (negotiation) {
        present.push({ id: 'negotiation-script', title: 'Compensation Negotiation', kind: 'text', body: String(negotiation) });
      }
      if (sourceNote) {
        present.push({ id: 'source', title: 'Source', kind: 'text', body: sourceNote });
      }

      return buildCareerPayload(true, 'ok', briefing, null, present);
    })();

    let budgetTimer: any = null;
    const budget = new Promise(function (resolve) {
      budgetTimer = setTimeout(function () { resolve('budget-exhausted'); }, SKILL_BUDGET_MS);
    });

    const outcome = await Promise.race([work, budget]);
    clearTimeout(budgetTimer);

    if (outcome === 'budget-exhausted') {
      emitAndExit(false, 'not-connected', null, 'Interview prep and negotiation guidance did not complete within the ' + Math.round(SKILL_BUDGET_MS / 1000) + 's deadline of this skill. The assistant model (brain) may still be processing the request; retry, and check the Brain activity log for the matching entries', NOT_CONNECTED_BODY);
    }
    return outcome;
  }
});
INTERVIEW_COMPENSATION_BATTLECARD.configSchema = CAREER_WRAPPER_CONFIG_SCHEMA;
export { INTERVIEW_COMPENSATION_BATTLECARD };