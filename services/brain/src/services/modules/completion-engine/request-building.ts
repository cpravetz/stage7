import * as crypto from 'crypto';
import type { CompletionOptions } from '../../BrainService';
import type { CompletionRequest } from '../../../providers/Provider';
import type { Candidate } from './CompletionAttemptContext';

export function buildCacheKey(prompt: string, systemPrompt: string | undefined, options: CompletionOptions): string {
  const promptHash = crypto.createHash('sha256').update(prompt).digest('hex').slice(0, 16);
  const systemHash = systemPrompt
    ? crypto.createHash('sha256').update(systemPrompt).digest('hex').slice(0, 8)
    : 'none';
  const formatHash = `${options.inputFormat || 'none'}:${options.outputFormat || 'none'}`;
  return `brain:complete:auto:${promptHash}:${systemHash}:${formatHash}`;
}

export function buildRoutingSessionKey(options: CompletionOptions): string | undefined {
  const routingSessionId = options.routingSessionId?.trim();
  return routingSessionId ? `${options.missionId || 'brain'}:${routingSessionId}` : undefined;
}

export function buildMessages(systemPrompt: string | undefined, prompt: string): CompletionRequest['messages'] {
  const messagesBase: CompletionRequest['messages'] = [];
  if (systemPrompt) messagesBase.push({ role: 'system', content: systemPrompt });
  messagesBase.push({ role: 'user', content: prompt });
  return messagesBase;
}

export function buildRoutingOptions(
  prompt: string,
  systemPrompt: string | undefined,
  options: CompletionOptions,
  freeModelsOnly: boolean | undefined,
): import('./CompletionAttemptContext').CompletionAttemptContext['routingOptions'] {
  return {
    task: prompt,
    maxTokens: options.maxTokens ?? 1024,
    estimatedPromptTokens: Math.ceil(((systemPrompt?.length ?? 0) + prompt.length) / 3.5),
    budget: options.budget,
    freeOnly: freeModelsOnly,
    optimizeFor: options.optimizeFor,
    inputFormat: options.inputFormat,
    outputFormat: options.outputFormat,
  };
}

export function buildCompletionRequest(
  candidate: Candidate,
  messagesBase: CompletionRequest['messages'],
  options: CompletionOptions,
): CompletionRequest {
  return {
    model: candidate.model.id,
    messages: messagesBase,
    maxTokens: options.maxTokens ?? 1024,
    temperature: options.temperature,
    inputFormat: options.inputFormat,
    outputFormat: options.outputFormat,
  };
}
