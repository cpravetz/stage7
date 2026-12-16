import { LLMProvider, ProviderInfo, CompletionRequest, CompletionResponse, ProviderModel, EmbeddingRequest, EmbeddingResponse } from './Provider';
import { buildJsonHeaders, buildListHeaders, endpointCandidates as buildEndpointCandidates } from './openai-compatible/endpoints';
import { discoverModels } from './openai-compatible/modelListing';
import { runEmbeddings } from './openai-compatible/embeddings';
import { runCompletion } from './openai-compatible/completion';
import type { EndpointCandidate, EndpointKind, OpenAICompatibleConfig } from './openai-compatible/types';

export type { OpenAICompatibleConfig } from './openai-compatible/types';

export class OpenAICompatibleProvider implements LLMProvider {
  readonly id: string;
  readonly name: string;
  readonly info: ProviderInfo;
  private apiBase: string;
  private apiKey?: string;
  private extraHeaders: Record<string, string>;
  private excludeModelIds: Set<string>;
  private defaultModels: OpenAICompatibleConfig['defaultModels'];
  private assumedCostPer1kTokens?: number;
  private listModelsPath?: string;
  private chatCompletionsPath: string;
  private completionsPath: string;
  private embeddingsPath: string;
  private modelCache: ProviderModel[] | null = null;

  constructor(config: OpenAICompatibleConfig) {
    this.id = config.id;
    this.name = config.name;
    this.apiBase = config.apiBase.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.extraHeaders = config.extraHeaders || {};
    this.excludeModelIds = new Set(config.excludeModelIds || []);
    this.defaultModels = config.defaultModels;
    this.assumedCostPer1kTokens = config.assumedCostPer1kTokens;
    this.listModelsPath = config.listModelsPath;
    this.chatCompletionsPath = config.chatCompletionsPath || '/chat/completions';
    this.completionsPath = config.completionsPath || '/completions';
    this.embeddingsPath = '/embeddings';
    this.info = {
      id: config.id,
      name: config.name,
      apiBase: this.apiBase,
      hasApiKey: !!config.apiKey,
      openAICompatible: true,
    };
  }

  // Allow updating API path overrides at runtime (e.g., from persisted settings)
  updatePathOverrides(overrides: { apiBase?: string; listModelsPath?: string; chatCompletionsPath?: string; completionsPath?: string }) {
    if (overrides.apiBase) this.apiBase = overrides.apiBase.replace(/\/+$/, '');
    if (overrides.listModelsPath) this.listModelsPath = overrides.listModelsPath;
    if (overrides.chatCompletionsPath) this.chatCompletionsPath = overrides.chatCompletionsPath;
    if (overrides.completionsPath) this.completionsPath = overrides.completionsPath;
    // Invalidate model cache when api base or list path changes
    if (overrides.apiBase || overrides.listModelsPath) this.modelCache = null;
    this.info.apiBase = this.apiBase;
  }

  /**
   * The completion endpoints to try, in order: the configured route first,
   * then the well-known OpenAI-compatible routes. A gateway whose API base
   * is missing its version prefix is also probed with that prefix added.
   */
  private endpointCandidates(
    configuredPath: string,
    fallbacks: string[],
  ): Array<{ url: string; base: string; path: string }> {
    return buildEndpointCandidates(this.apiBase, configuredPath, fallbacks);
  }

  /** Remembers an endpoint that answered, so later calls go straight to it. */
  private rememberEndpoint(base: string, path: string, kind: 'chat' | 'completions' | 'embeddings'): void {
    if (base !== this.apiBase) {
      this.apiBase = base;
      this.modelCache = null;
      this.info.apiBase = base;
    }
    if (kind === 'chat') this.chatCompletionsPath = path;
    else if (kind === 'embeddings') this.embeddingsPath = path;
    else this.completionsPath = path;
  }

  isAvailable(): boolean {
    return !!this.apiBase;
  }

  private isExcluded(id: string): boolean {
    return this.excludeModelIds.has(id);
  }

  async listModels(): Promise<ProviderModel[]> {
    if (this.modelCache) return this.modelCache;
    if (this.listModelsPath) {
      const mapped = await discoverModels({
        apiBase: this.apiBase,
        listModelsPath: this.listModelsPath,
        headers: buildListHeaders(this.extraHeaders, this.apiKey),
        providerId: this.id,
        excludeModelIds: this.excludeModelIds,
        assumedCostPer1kTokens: this.assumedCostPer1kTokens,
      });
      if (mapped) {
        this.modelCache = mapped;
        return mapped;
      }
    }
    const defaults = this.defaultModels.filter((m) => !this.isExcluded(m.id));
    this.modelCache = defaults;
    return defaults;
  }

  /**
   * Embeds texts through the provider's OpenAI-compatible embeddings endpoint,
   * probing the well-known routes when the configured one does not exist and
   * remembering the route that answered. Throws on failure — the route layer
   * owns degradation.
   */
  async embed(req: EmbeddingRequest): Promise<EmbeddingResponse> {
    return runEmbeddings({
      headers: buildJsonHeaders(this.extraHeaders, this.apiKey),
      embeddingsPath: this.embeddingsPath,
      endpointCandidates: (configuredPath, fallbacks) => this.endpointCandidates(configuredPath, fallbacks),
      rememberEndpoint: (base: string, path: string, kind: EndpointKind) => this.rememberEndpoint(base, path, kind),
    }, req);
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    return runCompletion({
      id: this.id,
      headers: buildJsonHeaders(this.extraHeaders, this.apiKey),
      chatCompletionsPath: this.chatCompletionsPath,
      completionsPath: this.completionsPath,
      getModelCache: () => this.modelCache,
      endpointCandidates: (configuredPath: string, fallbacks: string[]): EndpointCandidate[] =>
        this.endpointCandidates(configuredPath, fallbacks),
      rememberEndpoint: (base: string, path: string, kind: EndpointKind) => this.rememberEndpoint(base, path, kind),
      listModels: () => this.listModels(),
      ensureCatalog: async () => {
        if (!this.modelCache) {
          try { await this.listModels(); } catch { /* fall through; formats stay omitted */ }
        }
      },
    }, req);
  }
}
