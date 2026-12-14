import type { FeedEvent } from '../../stores/feedStore';

const ASK_USER_MARKER = '__ASK_USER__:';

export function stripAskUserMarker(text: string): string {
  if (!text.startsWith(ASK_USER_MARKER)) return text;
  try {
    const parsed = JSON.parse(text.slice(ASK_USER_MARKER.length));
    if (parsed && typeof parsed === 'object' && typeof (parsed as { question?: unknown }).question === 'string') {
      return String((parsed as { question: string }).question);
    }
  } catch {
    // fall through to plain-text strip below
  }
  return text.slice(ASK_USER_MARKER.length);
}

export function stripSecretPrefix(text: string): string {
  return text.replace(/^\s*\[secret:[a-z0-9_-]+\]\s*/i, '');
}

export function interactionQuestionText(event: Pick<FeedEvent, 'type' | 'message' | 'metadata'>): string {
  const data = event.metadata || {};
  const rawQuestion = typeof data.question === 'string' && data.question.trim()
    ? data.question.trim()
    : typeof event.message === 'string' && event.message.trim()
      ? event.message.trim()
      : '';
  if (rawQuestion) {
    let question = stripAskUserMarker(rawQuestion).trim();
    const payloadStart = question.indexOf('{');
    const candidates = [question, ...(payloadStart >= 0 ? [question.slice(payloadStart)] : [])];
    for (const candidate of candidates) {
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const value = (parsed as Record<string, unknown>).question;
          if (typeof value === 'string' && value.trim()) {
            question = value.trim();
            break;
          }
        }
      } catch {
        // Plain-text questions are supported alongside structured question payloads.
      }
    }
    if (/"question"\s*:/.test(question)) question = '';
    question = stripSecretPrefix(question)
      .replace(/<\/?(?:your_previous_reply|system_feedback|task)>/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (question && !/^(?:\{|\[)/.test(question)) return question;
  }
  if (event.type === 'permission_required') {
    const permission = data.permission;
    if (permission && typeof permission === 'object' && typeof (permission as { explanation?: unknown }).explanation === 'string') {
      return stripSecretPrefix(String((permission as { explanation: string }).explanation).trim());
    }
    return 'An Agent is waiting for permission to use a tool.';
  }
  return 'An Agent needs information to continue.';
}
