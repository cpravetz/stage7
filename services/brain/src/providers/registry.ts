import { LLMProvider } from './Provider';
import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';
import { AnthropicProvider } from './AnthropicProvider';
import { GeminiProvider } from './GeminiProvider';
import { CloudflareProvider } from './CloudflareProvider';
import { buildCustomProvidersFromEnv } from './customProviders';

function openAiProvider(): LLMProvider | undefined {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return undefined;
  return new OpenAICompatibleProvider({
    id: 'openai',
    name: 'OpenAI',
    apiBase: process.env.OPENAI_API_BASE || 'https://api.openai.com/v1',
    apiKey,
    listModelsPath: process.env.OPENAI_LIST_MODELS_PATH || '/models',
    chatCompletionsPath: process.env.OPENAI_CHAT_PATH || '/chat/completions',
    completionsPath: process.env.OPENAI_COMPLETIONS_PATH || '/completions',
    defaultModels: [
      { id: 'gpt-4o', capabilities: ['chat', 'vision', 'code', 'reasoning'], maxTokens: 128000, costPer1kTokens: 2.5 },
      { id: 'gpt-4o-mini', capabilities: ['chat', 'vision', 'code', 'reasoning'], maxTokens: 128000, costPer1kTokens: 0.15 },
      { id: 'gpt-4-turbo', capabilities: ['chat', 'vision', 'code', 'reasoning'], maxTokens: 128000, costPer1kTokens: 10 },
      { id: 'gpt-3.5-turbo', capabilities: ['chat', 'code'], maxTokens: 16385, costPer1kTokens: 0.5 },
      { id: 'o1', capabilities: ['chat', 'code', 'reasoning'], maxTokens: 200000, costPer1kTokens: 15 },
      { id: 'o1-mini', capabilities: ['chat', 'code', 'reasoning'], maxTokens: 128000, costPer1kTokens: 3 },
      { id: 'o3-mini', capabilities: ['chat', 'code', 'reasoning'], maxTokens: 200000, costPer1kTokens: 1.1 },
    ],
  });
}

function cloudflareProvider(): LLMProvider | undefined {
  const apiKey = process.env.CLOUDFLARE_WORKERS_AI_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_WORKERS_AI_ACCOUNT_ID;
  if (!apiKey || !accountId) return undefined;
  return new CloudflareProvider();
}

function openRouterProvider(): LLMProvider | undefined {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) return undefined;
  return new OpenAICompatibleProvider({
    id: 'openrouter',
    name: 'OpenRouter',
    apiBase: process.env.OPENROUTER_URL || 'https://openrouter.ai/api/v1',
    apiKey,
    listModelsPath: process.env.OPENROUTER_LIST_MODELS_PATH || '/models',
    chatCompletionsPath: process.env.OPENROUTER_CHAT_PATH || '/chat/completions',
    completionsPath: process.env.OPENROUTER_COMPLETIONS_PATH || '/completions',
    // OpenRouter advertises this model as free, which makes it win the router's
    // free-only ordering, but it ignores the system prompt and prefixes every
    // reply with a "Thinking Process:" scratchpad. Never advertise it.
    excludeModelIds: ['apodex/apodex-1.1-mini:free'],
    defaultModels: [
      { id: 'openai/gpt-4o', capabilities: ['chat', 'vision', 'code', 'reasoning'], maxTokens: 128000, costPer1kTokens: 2.5 },
      { id: 'openai/gpt-4o-mini', capabilities: ['chat', 'vision', 'code', 'reasoning'], maxTokens: 128000, costPer1kTokens: 0.15 },
      { id: 'anthropic/claude-3.5-sonnet', capabilities: ['chat', 'code', 'reasoning', 'creative'], maxTokens: 200000, costPer1kTokens: 3 },
      { id: 'google/gemini-1.5-flash', capabilities: ['chat', 'code', 'reasoning'], maxTokens: 1048576, costPer1kTokens: 0 },
      { id: 'deepseek/deepseek-chat', capabilities: ['chat', 'code', 'reasoning'], maxTokens: 64000, costPer1kTokens: 0.14 },
      { id: 'meta-llama/llama-4-maverick', capabilities: ['chat', 'vision', 'code'], maxTokens: 128000, costPer1kTokens: 0.18 },
    ],
  });
}

function mistralProvider(): LLMProvider | undefined {
  const apiKey = process.env.MISTRAL_API_KEY;
  if (!apiKey) return undefined;
  return new OpenAICompatibleProvider({
    id: 'mistral',
    name: 'Mistral',
    apiBase: process.env.MISTRAL_API_BASE || 'https://api.mistral.ai/v1',
    apiKey,
    listModelsPath: process.env.MISTRAL_LIST_MODELS_PATH || '/models',
    chatCompletionsPath: process.env.MISTRAL_CHAT_PATH || '/chat/completions',
    completionsPath: process.env.MISTRAL_COMPLETIONS_PATH || '/completions',
    defaultModels: [
      { id: 'mistral-large-latest', capabilities: ['chat', 'code', 'reasoning'], maxTokens: 128000, costPer1kTokens: 2 },
      { id: 'mistral-small-latest', capabilities: ['chat', 'code'], maxTokens: 32000, costPer1kTokens: 0.2 },
      { id: 'codestral-latest', capabilities: ['chat', 'code'], maxTokens: 32000, costPer1kTokens: 0.3 },
      { id: 'open-mistral-7b', capabilities: ['chat'], maxTokens: 32000, costPer1kTokens: 0.25 },
    ],
  });
}

function grokProvider(): LLMProvider | undefined {
  const apiKey = process.env.GROK_API_KEY || process.env.XAI_API_KEY;
  if (!apiKey) return undefined;
  return new OpenAICompatibleProvider({
    id: 'grok',
    name: 'Grok (xAI)',
    apiBase: process.env.GROK_API_BASE || 'https://api.x.ai/v1',
    apiKey,
    listModelsPath: process.env.GROK_LIST_MODELS_PATH || '/models',
    chatCompletionsPath: process.env.GROK_CHAT_PATH || '/chat/completions',
    completionsPath: process.env.GROK_COMPLETIONS_PATH || '/completions',
    defaultModels: [
      { id: 'grok-2-latest', capabilities: ['chat', 'code', 'reasoning', 'search'], maxTokens: 131072, costPer1kTokens: 2 },
      { id: 'grok-2-mini', capabilities: ['chat', 'code'], maxTokens: 131072, costPer1kTokens: 0.2 },
      { id: 'grok-beta', capabilities: ['chat', 'code', 'reasoning'], maxTokens: 131072, costPer1kTokens: 5 },
    ],
  });
}

function huggingFaceProvider(): LLMProvider | undefined {
  const apiKey = process.env.HUGGINGFACE_API_KEY || process.env.HF_TOKEN;
  if (!apiKey) return undefined;
  return new OpenAICompatibleProvider({
    id: 'huggingface',
    name: 'Hugging Face',
    apiBase: process.env.HUGGINGFACE_API_BASE || 'https://router.huggingface.co/v1',
    apiKey,
    listModelsPath: process.env.HUGGINGFACE_LIST_MODELS_PATH || '/models',
    chatCompletionsPath: process.env.HUGGINGFACE_CHAT_PATH || '/chat/completions',
    completionsPath: process.env.HUGGINGFACE_COMPLETIONS_PATH || '/completions',
    defaultModels: [
      { id: 'meta-llama/Llama-3.1-8B-Instruct', capabilities: ['chat', 'code'], maxTokens: 128000, costPer1kTokens: 0.06 },
      { id: 'meta-llama/Llama-3.1-70B-Instruct', capabilities: ['chat', 'code', 'reasoning'], maxTokens: 128000, costPer1kTokens: 0.59 },
      { id: 'Qwen/Qwen2.5-72B-Instruct', capabilities: ['chat', 'code', 'reasoning'], maxTokens: 32000, costPer1kTokens: 0.35 },
      { id: 'mistralai/Mistral-7B-Instruct-v0.3', capabilities: ['chat'], maxTokens: 32000, costPer1kTokens: 0.05 },
    ],
  });
}

function nvidiaProvider(): LLMProvider | undefined {
  // NVIDIA NIM. OpenAI-compatible, so this reuses OpenAICompatibleProvider rather
  // than a bespoke class.
  //
  // NVIDIA hands every account a block of free API credits, but the endpoint is a
  // metered paid service once they are spent. Its /models response publishes no
  // pricing fields at all, so every discovered model would otherwise arrive here
  // costless and be treated as free by ModelRouter's freeOnly filter -- which is
  // exactly how a metered provider quietly starts spending money on requests the
  // user expected a genuinely free model to serve. assumedCostPer1kTokens keeps
  // unpriced entries off that path. It is a guard against "free", not a quote:
  // NVIDIA bills per model, and the catalogue carries no rates to be accurate with.
  const apiKey = process.env.NVIDIA_API_KEY;
  if (!apiKey) return undefined;
  return new OpenAICompatibleProvider({
    id: 'nvidia',
    name: 'NVIDIA',
    apiBase: process.env.NVIDIA_API_BASE || 'https://integrate.api.nvidia.com/v1',
    apiKey,
    listModelsPath: process.env.NVIDIA_LIST_MODELS_PATH || '/models',
    chatCompletionsPath: process.env.NVIDIA_CHAT_PATH || '/chat/completions',
    completionsPath: process.env.NVIDIA_COMPLETIONS_PATH || '/completions',
    assumedCostPer1kTokens: 0.6,
    // Fallback catalogue, used only when /models cannot be reached. Ids here are
    // namespaced by publisher, matching what the live endpoint returns.
    defaultModels: [
      { id: 'meta/llama-3.1-8b-instruct', capabilities: ['chat', 'code'], maxTokens: 128000, costPer1kTokens: 0.15 },
      { id: 'meta/llama-3.3-70b-instruct', capabilities: ['chat', 'code', 'reasoning'], maxTokens: 128000, costPer1kTokens: 0.6 },
      { id: 'nvidia/llama-3.1-nemotron-70b-instruct', capabilities: ['chat', 'code', 'reasoning'], maxTokens: 128000, costPer1kTokens: 1.2 },
      { id: 'nvidia/nemotron-4-340b-instruct', capabilities: ['chat', 'code', 'reasoning'], maxTokens: 128000, costPer1kTokens: 3 },
    ],
  });
}

function openWebUiProvider(): LLMProvider | undefined {
  const url = process.env.OPENWEB_URL || process.env.OPENWEBUI_URL;
  if (!url) return undefined;
  let base = url.replace(/\/+$/, '');
  if (base.endsWith('/v1')) base = base.slice(0, -3);
  return new OpenAICompatibleProvider({
    id: 'openwebui',
    name: 'OpenWebUI',
    apiBase: base,
    apiKey: process.env.OPENWEBUI_API_KEY,
    listModelsPath: process.env.OPENWEB_LIST_MODELS_PATH || process.env.OPENWEBUI_LIST_MODELS_PATH || '/models',
    chatCompletionsPath: process.env.OPENWEB_CHAT_PATH || process.env.OPENWEBUI_CHAT_PATH || '/chat/completions',
    completionsPath: process.env.OPENWEB_COMPLETIONS_PATH || process.env.OPENWEBUI_COMPLETIONS_PATH || '/completions',
    defaultModels: [
      { id: 'llama3.2', capabilities: ['chat'], maxTokens: 0, costPer1kTokens: 0 },
      { id: 'mistral', capabilities: ['chat'], maxTokens: 0, costPer1kTokens: 0 },
      { id: 'codellama', capabilities: ['chat', 'code'], maxTokens: 0, costPer1kTokens: 0 },
      { id: 'gemma2', capabilities: ['chat', 'reasoning'], maxTokens: 0, costPer1kTokens: 0 },
    ],
  });
}

function ollamaProvider(): LLMProvider | undefined {
  const url = process.env.OLLAMA_API_BASE || process.env.OLLAMA_URL;
  if (!url) return undefined;
  let base = url.replace(/\/+$/, '');
  if (!base.endsWith('/v1')) base = `${base}/v1`;
  return new OpenAICompatibleProvider({
    id: 'ollama',
    name: 'Ollama',
    apiBase: base,
    apiKey: process.env.OLLAMA_API_KEY,
    listModelsPath: process.env.OLLAMA_LIST_MODELS_PATH || '/models',
    chatCompletionsPath: process.env.OLLAMA_CHAT_PATH || '/chat/completions',
    completionsPath: process.env.OLLAMA_COMPLETIONS_PATH || '/completions',
    defaultModels: [
      { id: 'llama3.2', capabilities: ['chat'], maxTokens: 0, costPer1kTokens: 0 },
      { id: 'mistral', capabilities: ['chat'], maxTokens: 0, costPer1kTokens: 0 },
      { id: 'codellama', capabilities: ['chat', 'code'], maxTokens: 0, costPer1kTokens: 0 },
      { id: 'gemma2', capabilities: ['chat', 'reasoning'], maxTokens: 0, costPer1kTokens: 0 },
    ],
  });
}

function anthropicProvider(): LLMProvider | undefined {
  return process.env.ANTHROPIC_API_KEY ? new AnthropicProvider() : undefined;
}

function geminiProvider(): LLMProvider | undefined {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY ? new GeminiProvider() : undefined;
}

const PROVIDER_BUILDERS: Array<() => LLMProvider | undefined> = [
  openAiProvider,
  cloudflareProvider,
  openRouterProvider,
  mistralProvider,
  grokProvider,
  huggingFaceProvider,
  nvidiaProvider,
  openWebUiProvider,
  ollamaProvider,
  anthropicProvider,
  geminiProvider,
];

export function buildProviderRegistry(): LLMProvider[] {
  const providers: LLMProvider[] = [];
  for (const build of PROVIDER_BUILDERS) {
    const provider = build();
    if (provider) providers.push(provider);
  }
  const existingIds = new Set(providers.map((p) => p.id));
  const customProviders = buildCustomProvidersFromEnv(existingIds);
  if (customProviders.length > 0) {
    providers.push(...customProviders);
  }
  return providers;
}
