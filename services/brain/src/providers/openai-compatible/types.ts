export interface OpenAICompatibleConfig {
  id: string;
  name: string;
  apiBase: string;
  apiKey?: string;
  defaultModels: Array<{ id: string; capabilities: string[]; maxTokens: number; costPer1kTokens: number }>;
  extraHeaders?: Record<string, string>;
  // Model ids the provider must never expose through listModels(), so they are
  // never registered with the router. Use this for catalogue entries that are
  // advertised but unusable (e.g. free models that leak scratchpad regardless
  // of the system prompt). Filtering here keeps the router purely declarative.
  excludeModelIds?: string[];
  // Cost attributed to catalogue entries that publish no pricing. Providers whose
  // endpoint is metered should set this so their models do not read as free to
  // ModelRouter's freeOnly filter. Omitted, unpriced models keep the historical
  // 0 = "assume free" behaviour, which is correct for local catalogues.
  assumedCostPer1kTokens?: number;
  listModelsPath?: string;
  chatCompletionsPath?: string;
  completionsPath?: string;
}

export interface EndpointCandidate {
  url: string;
  base: string;
  path: string;
}

export type EndpointKind = 'chat' | 'completions' | 'embeddings';

/**
 * Routes a gateway may serve its OpenAI-compatible API on. They are probed in
 * order when the configured route does not exist, so a provider that serves
 * the API under a different prefix still works without any configuration.
 */
export const CHAT_PATH_CANDIDATES = [
  '/chat/completions',
  '/v1/chat/completions',
  '/api/chat/completions',
  '/api/v1/chat/completions',
  '/openai/chat/completions',
];

export const COMPLETIONS_PATH_CANDIDATES = [
  '/completions',
  '/v1/completions',
  '/api/completions',
  '/api/v1/completions',
];

export const EMBEDDINGS_PATH_CANDIDATES = [
  '/embeddings',
  '/v1/embeddings',
  '/api/v1/embeddings',
];
