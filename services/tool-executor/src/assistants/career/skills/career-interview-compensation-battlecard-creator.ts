
import { Tool, SchemaRecord } from '../../../types';
import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import { careerResultSchema } from '../career-contract';
import { CAREER_DELEGATION_WITH_BRAIN_PREAMBLE } from './career-delegation-preamble';

// Preamble-injected helpers (sandbox IIFE scope).
declare function unwrapDelegated(res: any): any;
declare function cleanDelegatedText(text: any): string | null;
declare function delegatedText(payload: any): string | null;
declare function withDeadline(promise: any, ms: any): Promise<any>;
declare function resolveCareerTopic(args: any): Promise<{ via: 'delegated' | 'brain'; payload: any; text: string } | null>;
declare function callCareerBrain(args: any): Promise<any>;

const CAREER_WRAPPER_CONFIG_SCHEMA: SchemaRecord = { type: 'object', properties: {} };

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
  preamble: CAREER_DELEGATION_WITH_BRAIN_PREAMBLE,
  manifest: {
    lowerOrderTools: ['career-interview-prep', 'career-advisory'],
    configSchema: CAREER_WRAPPER_CONFIG_SCHEMA,
    actionLabel: 'Create interview briefing',
    // Brain may use its full 15-minute completion budget; allow additional time
    // for this skill to finish and for CodeExecutor to collect its result.
    timeoutMs: 960000
  },
  handler: async function handler(input, ctx) {
      const role = input.targetRole || '';
      const company = input.company || '';
      const NL = '\n';

      // This bounds the full skill operation, not an individual Brain request.
      // Brain owns the provider timeout; the operation budget leaves room for a
      // delegated-tool wait followed by Brain's 15-minute completion deadline.
      const SKILL_BUDGET_MS = Number(ctx.config?.skillBudgetMs) > 0
      ? Number(ctx.config?.skillBudgetMs)
      : 930000;
      // Bound on waiting for a delegated tool. The nested call exposes no signal of
      // its own, so this caps how long the skill WAITS for it; the request keeps
      // running in the parent and the child simply stops blocking on it. Sized to the
      // observed 23s delegation latency (a 27s outlier is capped and falls through to
      // the brain call), and to leave room for the fallback inside SKILL_BUDGET_MS.
      const DELEGATED_TIMEOUT_MS = Number(ctx.config?.delegatedTimeoutMs) > 0
      ? Number(ctx.config?.delegatedTimeoutMs)
      : 24000;
      let settled = false;

      function payload(success: any, status: any, data: any, error: any, present: any) {
      return { success: success, status: status, data: data || null, error: error || null, present: present || [] };
      }

      // Emits exactly one result and exits immediately, dropping any handle left open
      // by work still in flight. process.exit inside the write callback guarantees
      // stdout is flushed first, which a bare process.exit(0) would not.
      function emitAndExit(success: any, status: any, data: any, error: any, present: any) {
      if (settled) return;
      settled = true;
      const out = JSON.stringify(payload(success, status, data, error, present));
      process.stdout.write(out + '\n', function () { process.exit(0); });
      }

      const NOT_CONNECTED_BODY = [{ id: 'error', title: 'Not Connected', kind: 'text', body: 'Interview preparation requires a configured assistant model. Contact your administrator to set brainEndpoint in this Skill\'s configuration and verify model availability.' }];
      const NOT_CONNECTED_ERROR = 'Interview prep and negotiation guidance are unavailable; set brainEndpoint in this Skill configuration and ensure the assistant model is reachable';

      // Delegation helpers (unwrapDelegated, cleanDelegatedText, delegatedText,
      // withDeadline, resolveCareerTopic, callCareerBrain) are injected by the
      // sandbox preamble — see career-delegation-preamble.ts.
      const brainBase = function () { return String(ctx.config?.brainEndpoint || 'http://brain:3100').trim(); };
      const callBrain = function (prompt: any) {
        return callCareerBrain({
          base: brainBase(),
          prompt,
          systemPrompt: 'You are a career coach. Provide concise, practical guidance.',
          temperature: 0.4,
          maxTokens: 2048,
        });
      };
      const resolveTopic = function (toolId: any, toolInput: any, brainPrompt: any, brainUnwrap: any) {
        return resolveCareerTopic({
          delegate: ctx.delegate,
          callBrain,
          toolId,
          toolInput,
          brainPrompt,
          brainUnwrap,
          delegatedTimeoutMs: DELEGATED_TIMEOUT_MS,
        });
      };

      const work = (async function () {
      const delegatedTo = [];
      const coverage = [];
      const missing = [];
      const brainBacked = [];

      let questions = [];
      let negotiation = null;
      let sourceNote = null;

      if (role || company) {
      const brainPrompt = 'Generate 5-7 interview questions for a ' + (role || 'role') + ' position' + (company ? ' at ' + company : '') + '. Focus on the specific challenges, culture, and role expectations. Format as a plain list.';
      const negoPrompt = 'Generate compensation negotiation advice for a ' + (role || 'role') + ' position' + (company ? ' at ' + company : '') + '. Include market rate context, what to negotiate beyond base salary, and key tactics.';

      // A direct brain answer is plain prose, so the question list is split on
      // newlines exactly as the previous sequential fallback did; without this the
      // whole answer renders as one bullet.
      function brainPrepPayload(t: any) {
        if (!t) return null;
        const cleaned = cleanDelegatedText(t);
        return cleaned ? { summary: cleaned, questions: cleaned.split('\n').filter(function (l: string) { return l.trim().length > 0; }) } : null;
      }
      function brainProsePayload(t: any) {
        return t ? { summary: t } : null;
      }

      // The two topics are independent, so they run together; each waits on its own
      // delegation and only then, if that produced nothing, on its own brain call.
      // A run costs 2 brain calls when the delegations work and 4 when they do not,
      // rather than always paying for a fallback whose answer is thrown away.
      const [prepResult, advisoryResult] = await Promise.all([
        resolveTopic('career-interview-prep', { targetRole: role, company: company }, brainPrompt, brainPrepPayload),
        resolveTopic('career-advisory', { question: 'Generate compensation negotiation points for a ' + (role || 'role') + ' position at ' + (company || 'the company'), targetRole: role, company: company }, negoPrompt, brainProsePayload),
      ]);

      if (prepResult) {
        if (prepResult.via === 'delegated') delegatedTo.push('career-interview-prep');
        else brainBacked.push('interview-prep');
        coverage.push('interview-prep');
        const d = prepResult.payload;
        // career-interview-prep returns questions in summary (prose) or questions array
        if (Array.isArray(d.questions) && d.questions.length) {
          questions = d.questions.map(cleanDelegatedText).filter(Boolean);
        } else if (typeof d.summary === 'string' && d.summary.trim()) {
          // Split prose summary into lines, filter non-empty
          questions = d.summary.split('\n').map(cleanDelegatedText).filter(Boolean);
        } else if (typeof d.q_and_a === 'string' && d.q_and_a.trim()) {
          questions = d.q_and_a.split('\n').map(cleanDelegatedText).filter(Boolean);
        } else {
          // Fallback to delegatedText which handles the full payload
          const text = delegatedText(d);
          questions = text ? [text] : [];
        }
      } else {
        missing.push('interview-prep');
      }

      if (advisoryResult) {
        if (advisoryResult.via === 'delegated') delegatedTo.push('career-advisory');
        else brainBacked.push('negotiation-advice');
        coverage.push('negotiation-advice');
        negotiation = advisoryResult.text;
      } else {
        missing.push('negotiation-advice');
      }

      if (brainBacked.length) {
        sourceNote = 'Generated via direct brain call (' + brainBacked.join(', ') + ').';
      }
      }

      if (!questions.length && !negotiation) {
      return { success: false, status: 'not-connected', data: null, error: NOT_CONNECTED_ERROR, present: NOT_CONNECTED_BODY };
      return null;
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

      return { success: true, status: 'ok', data: briefing, error: null, present: present };
      })();

      let budgetTimer: any = null;
      const budget = new Promise(function (resolve) {
      budgetTimer = setTimeout(function () { resolve('budget-exhausted'); }, SKILL_BUDGET_MS);
      });

      const outcome = await Promise.race([work, budget]);
      // Released on both paths so a settled run does not hold the child open until the
      // budget would have fired.
      clearTimeout(budgetTimer);

      if (outcome === 'budget-exhausted') {
      // This is the skill's own deadline expiring, not evidence about the brain. The
      // previous wording claimed the brain "did not respond" and pointed at
      // BRAIN_URL and quota, which sent the investigation after a healthy service
      // that had in fact answered every request. Say what is actually known.
      emitAndExit(false, 'not-connected', null, 'Interview prep and negotiation guidance did not complete within the ' + Math.round(SKILL_BUDGET_MS / 1000) + 's deadline of this skill. The assistant model (brain) may still be processing the request; retry, and check the Brain activity log for the matching entries', NOT_CONNECTED_BODY);
      }
      return outcome;
    }
  });
INTERVIEW_COMPENSATION_BATTLECARD.configSchema = CAREER_WRAPPER_CONFIG_SCHEMA;
export { INTERVIEW_COMPENSATION_BATTLECARD };
