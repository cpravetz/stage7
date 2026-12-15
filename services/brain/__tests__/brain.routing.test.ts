import { BrainService } from '../src/services/BrainService';
import { SemanticCache } from '../src/services/SemanticCache';
import { LLMProvider, CompletionRequest, CompletionResponse, ProviderInfo } from '../src/providers/Provider';
import { BRAIN_MODEL_SELECTION_EXHAUSTED, BRAIN_MODEL_SELECTION_RETRY } from '@stage7/shared';

const mockProviderInfo: ProviderInfo = {
  id: 'mock',
  name: 'Mock Provider',
  apiBase: 'http://mock',
  hasApiKey: true,
  openAICompatible: true,
};

class MockProvider implements LLMProvider {
  readonly id = 'mock';
  readonly name = 'Mock Provider';
  readonly info: ProviderInfo = mockProviderInfo;
  lastRequest: CompletionRequest | null = null;
  failure: Error | null = null;
  modelFailures = new Map<string, Error>();
  responsesByModel = new Map<string, CompletionResponse>();
  calls = 0;
  available = true;
  response: CompletionResponse = {
    content: 'mocked response',
    model: 'mock-model',
    provider: 'mock',
    tokensUsed: 10,
  };
  isAvailable(): boolean { return this.available; }
  async listModels() {
    return [
      { id: 'mock-model', capabilities: ['chat', 'code', 'reasoning', 'creative'], maxTokens: 128000, costPer1kTokens: 0.1, inputFormat: 'image', outputFormat: 'text' },
      { id: 'mock-expensive', capabilities: ['chat'], maxTokens: 8192, costPer1kTokens: 5 },
    ];
  }
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.calls += 1;
    this.lastRequest = req;
    const modelFailure = this.modelFailures.get(req.model);
    if (modelFailure) throw modelFailure;
    if (this.failure) throw this.failure;
    return this.responsesByModel.get(req.model) || this.response;
  }
}

const mockProviderInstance = new MockProvider();
const mockProviderInstances: LLMProvider[] = [mockProviderInstance];

jest.mock('../src/providers/registry', () => ({
  buildProviderRegistry: () => mockProviderInstances,
}));

describe('BrainService (part 2)', () => {
  let brain: BrainService;
  let cache: SemanticCache;

  beforeEach(async () => {
    mockProviderInstances.splice(0, mockProviderInstances.length, mockProviderInstance);
    mockProviderInstance.lastRequest = null;
    mockProviderInstance.failure = null;
    mockProviderInstance.modelFailures.clear();
    mockProviderInstance.responsesByModel.clear();
    mockProviderInstance.calls = 0;
    mockProviderInstance.available = true;
    mockProviderInstance.response = {
      content: 'mocked response',
      model: 'mock-model',
      provider: 'mock',
      tokensUsed: 10,
    };
    cache = SemanticCache.getInstance();
    brain = new BrainService();
  });

  it('should pass systemPrompt to the provider when provided', async () => {
    await brain.complete('hi', { systemPrompt: 'you are a cat' });
    expect(mockProviderInstance.lastRequest).not.toBeNull();
    expect(mockProviderInstance.lastRequest!.messages[0].role).toBe('system');
    expect(mockProviderInstance.lastRequest!.messages[0].content).toBe('you are a cat');
    expect(mockProviderInstance.lastRequest!.messages[1].role).toBe('user');
    expect(mockProviderInstance.lastRequest!.messages[1].content).toBe('hi');
  });

  it('should pass inputFormat and outputFormat to the provider when provided', async () => {
    await brain.complete('chat response', {
      inputFormat: 'image',
      outputFormat: 'text',
    });
    expect(mockProviderInstance.lastRequest).not.toBeNull();
    expect(mockProviderInstance.lastRequest!.inputFormat).toBe('image');
    expect(mockProviderInstance.lastRequest!.outputFormat).toBe('text');
  });

  it('should not pass inputFormat and outputFormat when not provided', async () => {
    await brain.complete('chat response');
    expect(mockProviderInstance.lastRequest).not.toBeNull();
    expect(mockProviderInstance.lastRequest!.inputFormat).toBeUndefined();
    expect(mockProviderInstance.lastRequest!.outputFormat).toBeUndefined();
  });

  it('should cache the result on a second identical call', async () => {
    const r1 = await brain.complete('cache test prompt');
    expect(r1.cached).toBe(false);
    const r2 = await brain.complete('cache test prompt');
    expect(r2.cached).toBe(true);
    expect(r2.content).toBe('mocked response');
  });

  it('should pick the cheapest model that matches required capabilities', async () => {
    const result = await brain.complete('Help me write some code');
    expect(result.model).toBe('mock-model');
  });

  it('reuses a successful model across routing-session calls', async () => {
    const options = { missionId: 'mission-routing', routingSessionId: 'mission-routing:planner' };

    await brain.complete('Help me with a chat response', options);
    expect(mockProviderInstance.lastRequest?.model).toBe('mock-model');

    await brain.complete('Continue the chat response', options);
    expect(mockProviderInstance.lastRequest?.model).toBe('mock-model');

    await brain.complete('Summarize the chat response', options);
    expect(mockProviderInstance.lastRequest?.model).toBe('mock-model');
    expect(mockProviderInstance.calls).toBe(3);
  });

  it('does not select paid models when free-model-only is enabled and no free candidates exist', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => ({
      ok: true,
      json: async () => ({ data: { freeModelsOnly: true } }),
    }) as Response);
    const freeOnlyBrain = new BrainService();

    try {
      await expect(freeOnlyBrain.complete('Help me with a chat response', {
        missionId: 'mission-free-routing',
        routingSessionId: 'mission-free-routing:planner',
      })).rejects.toMatchObject({
        details: {
          code: BRAIN_MODEL_SELECTION_EXHAUSTED,
          eligibleModelCount: 0,
          freeModelsOnly: true,
        },
      });
      expect(mockProviderInstance.calls).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('keeps the provider usable when a single model is forbidden', async () => {
    // A 403 on one model is a model problem, not a provider problem: the
    // provider's other models must still be tried.
    mockProviderInstance.modelFailures.set(
      'mock-model',
      new Error('[mock] completion failed: 403 {"error":{"message":"This model is only available on agentic harnesses"}}'),
    );

    const result = await brain.complete('Describe the forbidden model case', {
      routingSessionId: 'mission-403-model:planner',
    });

    expect(result.content).toBe('mocked response');
    expect(mockProviderInstance.lastRequest?.model).toBe('mock-expensive');
  });

  it('does not open the provider circuit for model-scoped errors', async () => {
    const previousThreshold = process.env.BRAIN_CIRCUIT_THRESHOLD;
    process.env.BRAIN_CIRCUIT_THRESHOLD = '1';
    mockProviderInstance.modelFailures.set(
      'mock-model',
      new Error('[mock] completion failed: 403 {"error":{"message":"This model is only available on agentic harnesses"}}'),
    );

    try {
      const thresholdBrain = new BrainService();
      const result = await thresholdBrain.complete('Describe the model-scoped circuit case', {
        routingSessionId: 'mission-model-scoped-circuit',
      });

      expect(result.content).toBe('mocked response');
      expect(mockProviderInstance.lastRequest?.model).toBe('mock-expensive');
      expect(thresholdBrain.getCircuitBreakerStats().find((stat) => stat.provider === 'mock')).toMatchObject({
        state: 'closed',
        failures: 0,
      });
    } finally {
      if (previousThreshold === undefined) delete process.env.BRAIN_CIRCUIT_THRESHOLD;
      else process.env.BRAIN_CIRCUIT_THRESHOLD = previousThreshold;
    }
  });

  it('keeps the provider usable when a model is forbidden for the account', async () => {
    mockProviderInstance.modelFailures.set(
      'mock-model',
      new Error('[mock] completion failed: 403 {"error":{"message":"Your API key does not have access to this model"}}'),
    );

    const result = await brain.complete('Describe the account scoped model case', {
      routingSessionId: 'mission-403-account:planner',
    });

    expect(result.content).toBe('mocked response');
    expect(mockProviderInstance.lastRequest?.model).toBe('mock-expensive');
  });

  it('stops using a provider when the account itself is forbidden', async () => {
    // A 403 that names neither a model nor an endpoint denies the account,
    // so the provider is taken out of rotation instead of one model.
    mockProviderInstance.failure = new Error(
      '[mock] completion failed: 403 {"error":{"message":"Your organization is not allowed to use this provider"}}',
    );

    const options = { missionId: 'mission-403-provider', routingSessionId: 'mission-403-provider:planner' };
    await expect(brain.complete('Describe the forbidden provider case', options)).rejects.toBeDefined();

    const stats = brain.getCircuitBreakerStats();
    expect(stats.find((s) => s.provider === 'mock')?.state).toBe('open');

    await expect(brain.complete('Retry while the provider circuit is open', options)).rejects.toMatchObject({
      details: {
        code: BRAIN_MODEL_SELECTION_EXHAUSTED,
        attemptedModelCount: 2,
      },
    });

  });

  it('exhausts routing when every candidate provider is unavailable', async () => {
    mockProviderInstance.available = false;
    const options = { missionId: 'mission-unavailable', routingSessionId: 'mission-unavailable:planner' };

    await expect(brain.complete('Plan with no available provider', options)).rejects.toMatchObject({
      details: {
        code: BRAIN_MODEL_SELECTION_EXHAUSTED,
        eligibleModelCount: 1,
        attemptedModelCount: 1,
      },
    });

    await expect(brain.complete('Retry with no available provider', options)).rejects.toMatchObject({
      details: {
        code: BRAIN_MODEL_SELECTION_EXHAUSTED,
        attemptedModelCount: 2,
      },
    });
    expect(mockProviderInstance.calls).toBe(0);
  });

  it('reloads persisted measured outcomes and uses them in a later Brain instance', async () => {
    const models = {
      'baseline-cheap': {
        id: 'baseline-cheap',
        capabilities: ['chat', 'code'],
        maxTokens: 4096,
        costPer1kTokens: 0.05,
      },
      'measured-model': {
        id: 'measured-model',
        capabilities: ['chat', 'code'],
        maxTokens: 4096,
        costPer1kTokens: 0.09,
      },
    };
    const provider = {
      id: 'outcomes',
      name: 'Outcome Provider',
      info: {
        id: 'outcomes',
        name: 'Outcome Provider',
        apiBase: 'http://outcomes',
        hasApiKey: true,
        openAICompatible: true,
      },
      isAvailable: () => true,
      listModels: async () => Object.values(models),
      complete: async (req: CompletionRequest) => {
        if (req.model === 'baseline-cheap') throw new Error('model baseline-cheap does not exist');
        return {
          content: 'outcome response',
          model: req.model,
          provider: 'outcomes',
          tokensUsed: 10,
        };
      },
    } satisfies LLMProvider;
    mockProviderInstances.push(provider);

    const persistedMetrics: Record<string, Record<string, unknown>> = {};
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method || 'GET';
      if (url.endsWith('/api/artifacts/documents/llm-config')) {
        return { ok: true, json: async () => ({ data: { freeModelsOnly: false } }) } as Response;
      }
      if (url.endsWith('/api/artifacts/brain/performance-metrics')) {
        if (method === 'PUT') {
          const metric = JSON.parse(String(init?.body)) as { model: string; provider: string } & Record<string, unknown>;
          persistedMetrics[`${metric.provider}:${metric.model}`] = metric;
          return { ok: true, status: 204, json: async () => ({}) } as Response;
        }
        return { ok: true, status: 200, json: async () => ({ metrics: Object.values(persistedMetrics) }) } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });

    try {
      const firstBrain = new BrainService();
      const measuredResult = await firstBrain.complete('implement code', { optimizeFor: 'balanced' });
      expect(measuredResult.model).toBe('measured-model');
      expect(persistedMetrics['outcomes:baseline-cheap']).toMatchObject({
        failedRequests: 1,
        successRate: 0,
      });
      expect(persistedMetrics['outcomes:measured-model']).toMatchObject({
        successfulRequests: 1,
        successRate: 1,
        avgLatencyMs: expect.any(Number),
        avgCostPerRequest: expect.any(Number),
        costRequests: 1,
      });
      expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/api/artifacts/brain/performance-metrics'),
      expect.objectContaining({ method: 'PUT' }),
      );

      const reloadedBrain = new BrainService();
      const laterResult = await reloadedBrain.complete('chat response after reload');
      expect(laterResult.model).toBe('measured-model');
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/api/artifacts/brain/performance-metrics'),
        { method: 'GET' },
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('excludes a complained model from its routing session so the next turn tries another model', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method || 'GET';
      if (url.endsWith('/api/artifacts/documents/llm-config')) {
        return { ok: true, json: async () => ({ data: { freeModelsOnly: false } }) } as Response;
      }
      if (url.endsWith('/api/artifacts/brain/performance-metrics')) {
        if (method === 'PUT') {
          return { ok: true, status: 204, json: async () => ({}) } as Response;
        }
        return { ok: true, status: 200, json: async () => ({ metrics: [] }) } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });

    try {
      const options = { missionId: 'mission-complaint', routingSessionId: 'mission-complaint:planner' };

      const first = await brain.complete('Help me with a chat response', options);
      expect(mockProviderInstance.lastRequest?.model).toBe('mock-model');

      expect(await brain.recordComplaint(first.requestId)).toBe(true);

      await brain.complete('Continue the chat response', options);
      expect(mockProviderInstance.lastRequest?.model).not.toBe('mock-model');
      expect(mockProviderInstance.lastRequest?.model).toBe('mock-expensive');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('routes past a model that returns an empty completion', async () => {
    mockProviderInstance.responsesByModel.set('mock-model', {
      content: '',
      model: 'mock-model',
      provider: 'mock',
      tokensUsed: 0,
    });
    mockProviderInstance.responsesByModel.set('mock-expensive', {
      content: 'fallback response',
      model: 'mock-expensive',
      provider: 'mock',
      tokensUsed: 10,
    });

    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method || 'GET';
      if (url.endsWith('/api/artifacts/documents/llm-config')) {
        return { ok: true, json: async () => ({ data: { freeModelsOnly: false } }) } as Response;
      }
      if (url.endsWith('/api/artifacts/brain/performance-metrics')) {
        if (method === 'PUT') {
          return { ok: true, status: 204, json: async () => ({}) } as Response;
        }
        return { ok: true, status: 200, json: async () => ({ metrics: [] }) } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });

    try {
      const result = await brain.complete('Help me with a chat response', {
        missionId: 'mission-empty-provider',
        routingSessionId: 'mission-empty-provider:planner',
      });

      expect(result.content).toBe('fallback response');
      expect(result.model).toBe('mock-expensive');
      expect(mockProviderInstance.calls).toBe(2);
      expect(brain.getLogs()).toEqual(expect.arrayContaining([
        expect.objectContaining({
          missionId: 'mission-empty-provider',
          model: 'mock-model',
          success: false,
          error: 'Provider returned an empty completion',
        }),
      ]));
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('reports a retryable routing error while eligible models remain', async () => {
    const previousDeadline = process.env.BRAIN_COMPLETION_DEADLINE_MS;
    const previousAttemptTimeout = process.env.BRAIN_PROVIDER_ATTEMPT_TIMEOUT_MS;
    process.env.BRAIN_COMPLETION_DEADLINE_MS = '1';
    process.env.BRAIN_PROVIDER_ATTEMPT_TIMEOUT_MS = '1';

    try {
      await expect(brain.complete('Help me with a chat response', {
        missionId: 'mission-deadline',
        routingSessionId: 'mission-deadline:planner',
      })).rejects.toMatchObject({
        statusCode: 503,
        details: {
          code: BRAIN_MODEL_SELECTION_RETRY,
          remainingModelCount: 2,
        },
      });
    } finally {
      if (previousDeadline === undefined) delete process.env.BRAIN_COMPLETION_DEADLINE_MS;
      else process.env.BRAIN_COMPLETION_DEADLINE_MS = previousDeadline;
      if (previousAttemptTimeout === undefined) delete process.env.BRAIN_PROVIDER_ATTEMPT_TIMEOUT_MS;
      else process.env.BRAIN_PROVIDER_ATTEMPT_TIMEOUT_MS = previousAttemptTimeout;
    }
  });

  it('should list providers', () => {
    const providers = brain.listProviders();
    expect(providers.length).toBe(1);
    expect(providers[0].id).toBe('mock');
  });

  it('should expose available models', () => {
    const models = brain.listAvailableModels();
    expect(Array.isArray(models)).toBe(true);
  });

  it('should validate structured output', () => {
    const schema = require('zod').z.object({ name: require('zod').z.string() });
    const out = brain.validateStructuredOutput(schema, { name: 'alice' });
    expect(out).toEqual({ name: 'alice' });
  });
});
