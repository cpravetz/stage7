import { serializePreamble } from '../../../adk/code-skill-factory/preamble-serializer';
import {
  unwrapDelegated,
  cleanDelegatedText,
  delegatedText,
  withDeadline,
  withBudget,
} from './career-delegation';

/** Shared preamble for career skills that delegate to lower-order tools. */
export const CAREER_DELEGATION_PREAMBLE = serializePreamble([
  unwrapDelegated,
  cleanDelegatedText,
  delegatedText,
  withDeadline,
  withBudget,
]);

/**
 * Resolves a topic from its delegated tool, falling back to a direct brain call
 * only when the delegation yields nothing usable.
 */
export async function resolveCareerTopic(args: {
  delegate: (toolId: string, toolInput: any) => Promise<any>;
  callBrain: (prompt: string) => Promise<any>;
  toolId: string;
  toolInput: any;
  brainPrompt: string;
  brainUnwrap: (direct: any) => any;
  delegatedTimeoutMs: number;
}): Promise<{ via: 'delegated' | 'brain'; payload: any; text: string } | null> {
  const { delegate, callBrain, toolId, toolInput, brainPrompt, brainUnwrap, delegatedTimeoutMs } = args;
  let raw = null;
  try {
    raw = await withDeadline(delegate(toolId, toolInput), delegatedTimeoutMs);
  } catch (e) {
    raw = null;
  }
  const payload = unwrapDelegated(raw);
  const text = delegatedText(payload);
  if (text) return { via: 'delegated', payload, text };
  const direct = await callBrain(brainPrompt);
  const brainPayload = brainUnwrap(direct);
  const brainText = delegatedText(brainPayload);
  return brainText ? { via: 'brain', payload: brainPayload, text: brainText } : null;
}

/** Calls the configured brain endpoint for a career skill prompt. */
export async function callCareerBrain(args: {
  base: string;
  prompt: string;
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
}): Promise<any> {
  const { base, prompt, systemPrompt, temperature, maxTokens } = args;
  if (!base) return null;
  try {
    const res = await fetch(base + '/api/brain/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemPrompt,
        prompt,
        options: { temperature, maxTokens },
      }),
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    return data.content || data.summary || null;
  } catch (e) {
    return null;
  }
}

/** Preamble that additionally exposes the brain-delegation helpers. */
export const CAREER_DELEGATION_WITH_BRAIN_PREAMBLE =
  CAREER_DELEGATION_PREAMBLE + '\n' + serializePreamble([resolveCareerTopic, callCareerBrain]);
