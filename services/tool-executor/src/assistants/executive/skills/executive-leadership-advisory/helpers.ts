// @ts-nocheck
import { SAFETY } from './constants';

export function leadershipFail(ctx: any, status: string, message: string, title: string, extra?: Record<string, unknown>) {
  const base: any = {
    success: false,
    status: status,
    error: message,
    data: null,
    present: [ctx.render.text('notice', title, [message, '', SAFETY])],
  };
  if (extra) {
    Object.keys(extra).forEach(function (key: string) {
      base[key] = extra[key];
    });
  }
  return base;
}

export function buildProfile(data: any) {
  return {
    role: data.role || '',
    level: data.level || '',
    strengths: Array.isArray(data.strengths) ? data.strengths : [],
    gaps: Array.isArray(data.gaps) ? data.gaps : [],
    goals: Array.isArray(data.goals) ? data.goals : [],
    context: data.context || '',
  };
}

export function textMetrics(text: string) {
  const wordCount = text.split(/\s+/).filter(function (w: string) { return w.length > 0; }).length;
  const sentenceCount = text.split(/[.!?]+/).filter(function (s: string) { return s.trim().length > 0; }).length;
  const avgWordsPerSentence = sentenceCount > 0 ? Math.round(wordCount / sentenceCount) : 0;
  const paragraphCount = text.split(/\n\s*\n/).filter(function (p: string) { return p.trim().length > 0; }).length;
  return { wordCount: wordCount, sentenceCount: sentenceCount, avgWordsPerSentence: avgWordsPerSentence, paragraphCount: paragraphCount };
}
