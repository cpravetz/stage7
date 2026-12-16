import { careerResultSchema } from '../career-contract';

export const CAREER_WRAPPER_CONFIG_SCHEMA = { type: 'object', properties: {} };

export function buildCareerPayload(success: boolean, status: string, data: any, error: string | null, present: any[]) {
  return { success, status, data: data || null, error: error || null, present: present || [] };
}

export const NOT_CONNECTED_BODY = [{ id: 'error', title: 'Not Connected', kind: 'text', body: 'Interview preparation requires a configured assistant model. Contact your administrator to set brainEndpoint in this Skill\'s configuration and verify model availability.' }];
export const NOT_CONNECTED_ERROR = 'Interview prep and negotiation guidance are unavailable; set brainEndpoint in this Skill configuration and ensure the assistant model is reachable';

export function buildNotConnectedResult() {
  return { success: false, status: 'not-connected', data: null, error: NOT_CONNECTED_ERROR, present: NOT_CONNECTED_BODY };
}

export function buildEmitAndExit(settled: { current: boolean }) {
  return function emitAndExit(success: any, status: any, data: any, error: any, present: any) {
    if (settled.current) return;
    settled.current = true;
    const out = JSON.stringify(buildCareerPayload(success, status, data, error, present));
    process.stdout.write(out + '\n', function () { process.exit(0); });
  };
}

export function getSkillBudgetMs(ctx: any): number {
  return Number(ctx.config?.skillBudgetMs) > 0 ? Number(ctx.config?.skillBudgetMs) : 930000;
}

export function getDelegatedTimeoutMs(ctx: any): number {
  return Number(ctx.config?.delegatedTimeoutMs) > 0 ? Number(ctx.config?.delegatedTimeoutMs) : 24000;
}

export function getBrainBase(ctx: any): string {
  return String(ctx.config?.brainEndpoint || 'http://brain:3100').trim();
}

export function buildCallBrain(ctx: any) {
  const brainBase = getBrainBase(ctx);
  return function (prompt: string) {
    return callCareerBrain({
      base: brainBase,
      prompt,
      systemPrompt: 'You are a career coach. Provide concise, practical guidance.',
      temperature: 0.4,
      maxTokens: 2048,
    });
  };
}

export function buildResolveTopic(ctx: any, callBrain: any, delegatedTimeoutMs: number) {
  return function (toolId: string, toolInput: any, brainPrompt: string, brainUnwrap: any) {
    return resolveCareerTopic({
      delegate: ctx.delegate,
      callBrain,
      toolId,
      toolInput,
      brainPrompt,
      brainUnwrap,
      delegatedTimeoutMs,
    });
  };
}

export function cleanAndSplitQuestions(text: string | null | undefined): string[] {
  if (!text) return [];
  const cleaned = cleanDelegatedText(text);
  return cleaned ? cleaned.split('\n').filter((l: string) => l.trim().length > 0) : [];
}

export function cleanAndSplitProse(text: string | null | undefined): string[] {
  if (!text) return [];
  return text.split('\n').map(cleanDelegatedText).filter((line): line is string => Boolean(line));
}

export function extractQuestionsFromPayload(payload: any): string[] {
  if (!payload) return [];
  if (Array.isArray(payload.questions) && payload.questions.length) {
    return payload.questions.map(cleanDelegatedText).filter(Boolean);
  }
  if (typeof payload.summary === 'string' && payload.summary.trim()) {
    return payload.summary.split('\n').map(cleanDelegatedText).filter(Boolean);
  }
  if (typeof payload.q_and_a === 'string' && payload.q_and_a.trim()) {
    return payload.q_and_a.split('\n').map(cleanDelegatedText).filter(Boolean);
  }
  const text = delegatedText(payload);
  return text ? [text] : [];
}

export function extractNegotiationFromPayload(payload: any): string | null {
  if (!payload) return null;
  return payload.text || payload.summary || delegatedText(payload);
}

declare function unwrapDelegated(res: any): any;
declare function cleanDelegatedText(text: any): string | null;
declare function delegatedText(payload: any): string | null;
declare function withDeadline(promise: any, ms: any): Promise<any>;
declare function resolveCareerTopic(args: any): Promise<{ via: 'delegated' | 'brain'; payload: any; text: string } | null>;
declare function callCareerBrain(args: any): Promise<any>;