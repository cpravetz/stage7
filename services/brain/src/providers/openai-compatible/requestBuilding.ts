import type { CompletionMessage, CompletionRequest, ProviderModel } from '../Provider';
import { formatTokens } from './modelMetadata';

export function buildFormatFields(
  req: CompletionRequest,
  entry: ProviderModel | undefined,
): Record<string, unknown> {
  // input_format / output_format are not part of the OpenAI-compatible
  // schema. Only emit them when the model's own catalog entry advertises
  // support for the requested format; otherwise the gateway rejects the
  // request (e.g. Mistral returns 422 "extra inputs are not permitted").
  const fields: Record<string, unknown> = {};
  if (req.inputFormat && formatTokens(entry?.inputFormat).includes(req.inputFormat.toLowerCase())) {
    fields.input_format = req.inputFormat;
  }
  if (req.outputFormat && formatTokens(entry?.outputFormat).includes(req.outputFormat.toLowerCase())) {
    fields.output_format = req.outputFormat;
  }
  return fields;
}

export function findModelEntry(
  modelCache: ProviderModel[] | null,
  model: string,
): ProviderModel | undefined {
  return modelCache?.find((m) => m.id === model);
}

export function buildChatBody(
  req: CompletionRequest,
  model: string,
  modelCache: ProviderModel[] | null,
): Record<string, unknown> {
  return {
    model,
    messages: req.messages,
    max_tokens: req.maxTokens,
    temperature: req.temperature,
    ...buildFormatFields(req, findModelEntry(modelCache, model)),
  };
}

export function buildCompletionsPrompt(messages: CompletionMessage[]): string {
  return messages.map((m: CompletionMessage) => `${m.role}: ${m.content}`).join('\n');
}

export function buildCompletionsBody(
  req: CompletionRequest,
  modelCache: ProviderModel[] | null,
): Record<string, unknown> {
  return {
    model: req.model,
    prompt: buildCompletionsPrompt(req.messages),
    max_tokens: req.maxTokens,
    temperature: req.temperature,
    ...buildFormatFields(req, findModelEntry(modelCache, req.model)),
  };
}
