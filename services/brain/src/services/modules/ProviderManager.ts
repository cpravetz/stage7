import { LLMProvider } from '../../providers/Provider';
import { ModelRouter, ModelDefinition } from '../ModelRouter';
import { logger } from '../../utils/logger';

function isModelRouter(value: unknown): value is ModelRouter {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as ModelRouter & LLMProvider;
  return (typeof candidate.registerModels === 'function' || typeof candidate.registerModel === 'function')
    && typeof candidate.complete !== 'function';
}

function isLLMProvider(value: unknown): value is LLMProvider {
  return typeof value === 'object'
    && value !== null
    && typeof (value as LLMProvider).listModels === 'function';
}

export class ProviderManager {
  private providers: LLMProvider[];
  private modelCatalogReady: Promise<void> = Promise.resolve();
  private router?: ModelRouter;

  constructor(providers: LLMProvider[] = [], router?: ModelRouter) {
    this.providers = providers ?? [];
    this.router = router;
    if (router) {
      this.modelCatalogReady = Promise.all(
        this.providers.map((provider) => this.registerProviderModels(provider, router)),
      ).then(() => undefined);
    }
    logger.info({ providers: this.providers.map((p) => p.id) }, 'ProviderManager initialized with providers');
  }

  registerProviderModels(provider: LLMProvider, router?: ModelRouter): Promise<void>;
  registerProviderModels(router: ModelRouter, provider: LLMProvider): Promise<void>;
  registerProviderModels(
    providerOrRouter: LLMProvider | ModelRouter,
    routerOrProvider?: ModelRouter | LLMProvider,
  ): Promise<void> {
    let provider: LLMProvider | undefined;
    let router: ModelRouter | undefined;
    for (const arg of [providerOrRouter, routerOrProvider]) {
      if (arg === undefined) continue;
      if (isModelRouter(arg)) router = arg;
      else if (isLLMProvider(arg)) provider = arg;
    }
    if (!provider) {
      return Promise.reject(new TypeError('registerProviderModels requires an LLMProvider'));
    }
    const operation = this.performRegisterProviderModels(provider, router ?? this.router);
    this.modelCatalogReady = Promise.all([this.modelCatalogReady, operation]).then(() => undefined);
    return operation;
  }

  private async performRegisterProviderModels(provider: LLMProvider, router?: ModelRouter): Promise<void> {
    try {
      const models = await provider.listModels();
      const defs: ModelDefinition[] = models.map((m) => ({
        id: m.id,
        provider: provider.id,
        costPer1kTokens: m.costPer1kTokens,
        maxTokens: m.maxTokens,
        capabilities: m.capabilities,
        inputFormat: m.inputFormat,
        outputFormat: m.outputFormat,
      }));
      if (typeof router?.registerModels === 'function') {
        router.registerModels(defs);
      } else if (typeof router?.registerModel === 'function') {
        for (const def of defs) router.registerModel(def);
      }
      logger.info({ provider: provider.id, count: defs.length }, 'Registered models from provider');
    } catch (err) {
      logger.warn({ provider: provider.id, err: err instanceof Error ? err.message : String(err) }, 'Failed to list provider models, using defaults');
    }
  }

  getProviders(): LLMProvider[] {
    return this.providers;
  }

  listProviders(): Array<{ id: string; name: string; hasApiKey: boolean; openAICompatible: boolean }> {
    return this.providers.map((p) => ({
      id: p.id,
      name: p.name,
      hasApiKey: p.info?.hasApiKey ?? false,
      openAICompatible: p.info?.openAICompatible ?? false,
    }));
  }

  getModelCatalogReady(): Promise<void> {
    return this.modelCatalogReady;
  }

  findProviderById(providerId: string): LLMProvider | undefined {
    return this.providers.find((p) => p.id === providerId);
  }
}
