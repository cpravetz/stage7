import type { CompletionResponse, EmbeddingResponse } from '../Provider';
import { firstNonEmptyString } from './modelMetadata';

/**
 * Normalizes a response for both /chat/completions and /completions.
 * Throws when the model refused (chat message with refusal and no content).
 */
export function parseCompletionResponse(
  data: any,
  providerId: string,
  requestedModel: string,
): CompletionResponse {
  let content = '';
  let reasoning: string | undefined;
  if (data.choices && data.choices[0] && data.choices[0].message) {
    content = data.choices[0].message.content ?? '';
    // Extract the model's chain-of-thought / reasoning field, if present.
    // Reasoning-capable models (o1, o3-mini, OpenRouter reasoning models)
    // return a separate reasoning/thinking field alongside the final content.
    reasoning = firstNonEmptyString([
      data.choices[0].message.reasoning,
      data.choices[0].message.reasoning_content,
      data.reasoning,
      data.thought,
    ]);
    if (!content && data.choices[0].message.refusal) {
      throw new Error(`[${providerId}] model refused: ${data.choices[0].message.refusal}`);
    }
  } else if (data.choices && data.choices[0] && data.choices[0].text) {
    content = data.choices[0].text;
    reasoning = firstNonEmptyString([data.reasoning, data.thought]);
  } else if (data.output && Array.isArray(data.output) && data.output[0] && data.output[0].content) {
    content = data.output[0].content[0].text || '';
    reasoning = firstNonEmptyString([
      data.output[0].reasoning,
      data.output[0].reasoning_content,
      data.reasoning,
      data.thought,
    ]);
  }

  const tokensUsed = (data.usage && (data.usage.completion_tokens && data.usage.prompt_tokens))
    ? (data.usage.completion_tokens + data.usage.prompt_tokens)
    : data.usage?.total_tokens;
  return {
    content,
    model: data.model || requestedModel,
    provider: providerId,
    tokensUsed,
    raw: data,
    reasoning: reasoning || undefined,
  };
}

interface EmbeddingsData {
  data?: Array<{ embedding?: number[]; index?: number }>;
  model?: string;
}

export function parseEmbeddingsResponse(
  data: EmbeddingsData,
  requestedModel: string,
  expectedCount: number,
): EmbeddingResponse {
  const vectors: number[][] = [];
  for (const item of data.data || []) {
    if (!item.embedding?.length) throw new Error(`Provider returned an embedding without values for input ${item.index}`);
    vectors[item.index ?? vectors.length] = item.embedding;
  }
  if (vectors.length !== expectedCount) {
    throw new Error(`Embedding count mismatch: sent ${expectedCount}, received ${vectors.length}`);
  }
  return { model: data.model || requestedModel, vectors };
}
