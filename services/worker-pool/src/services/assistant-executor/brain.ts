import {
  AssistantDefinition,
  DEFAULT_TENANT_ID,
  httpRequest,
  llmCallTimeoutMs,
  parseSpendLimitRefusalPayload,
} from '@stage7/shared';
import { parseJsonBody } from './responseParsing';
import type { BrainCallResult, ConversationMessage } from './types';

function resolveEntityId(definition: AssistantDefinition): string {
  return typeof definition.metadata?.entityId === 'string' && definition.metadata.entityId.trim()
    ? definition.metadata.entityId.trim()
    : definition.id;
}

function formatConversation(conversation: ConversationMessage[]): string {
  return conversation
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
    .join('\n\n');
}

export async function callBrain(
  definition: AssistantDefinition,
  systemPrompt: string,
  conversation: ConversationMessage[],
): Promise<BrainCallResult> {
  const brainUrl = process.env.BRAIN_URL || 'http://brain:3100';
  const prompt = formatConversation(conversation);
  // Entity-memory context: brain keys memories by sha256(tenantId\0assistantId\0entityId),
  // so the same three values the extraction path wrote under must be sent
  // here or the nudges can never fire. The slot default matches the
  // extraction fallback (assistantId) and DEFAULT_TENANT_ID.
  const entityId = resolveEntityId(definition);
  try {
    const res = await httpRequest(`${brainUrl}/api/brain/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt,
        systemPrompt,
        maxTokens: 4096,
        temperature: 0.7,
        entityId,
        assistantId: definition.id,
        tenantId: definition.tenantId || DEFAULT_TENANT_ID,
        // Spend attribution (OD-5): assistant-initiated spend keys to the
        // assistant's owner; undefined falls to Brain's system bucket.
        ...(definition.ownerId ? { userId: definition.ownerId } : {}),
      }),
      timeoutMs: llmCallTimeoutMs(),
    });
    if (!res.ok) {
      if (res.status === 429) {
        // Preserve the Brain's spend-limit refusal contract so the caller
        // can surface the limit-reached notice instead of a generic failure
        // string (OD-5 review finding B). A malformed body is not a refusal.
        // Read the body once: a buffered Response can be consumed a single time.
        const text = await res.text();
        const refusal = parseSpendLimitRefusalPayload(parseJsonBody(text));
        if (refusal) {
          return { ok: false, error: `Brain returned ${res.status}: LLM spending limit reached`, spendRefusal: refusal };
        }
        return { ok: false, error: `Brain returned ${res.status}: ${text.slice(0, 200)}` };
      }
      const text = await res.text();
      return { ok: false, error: `Brain returned ${res.status}: ${text.slice(0, 200)}` };
    }
    const data = await res.json() as { content: string; tokensUsed?: number };
    return { ok: true, content: data.content, tokensUsed: data.tokensUsed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
