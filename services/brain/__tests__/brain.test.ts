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

describe('BrainService', () => {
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

  afterAll(() => {
    cache.disconnect();
  });

  it('should complete a prompt and return a result', async () => {
    const result = await brain.complete('Hello, world!');
    expect(result.content).toBe('mocked response');
    expect(result.model).toBe('mock-model');
    expect(result.provider).toBe('mock');
    expect(result.cached).toBe(false);
    expect(result.tokensUsed).toBe(10);
  });

  it('persists quality complaints so later routing can use them after restart', async () => {
    let persistedMetrics: Record<string, Record<string, unknown>> = {};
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
      const result = await brain.complete('Validate this arithmetic answer.');
      expect(await brain.recordComplaint(result.requestId)).toBe(true);
      expect(await brain.recordComplaint(result.requestId)).toBe(true);
      expect(persistedMetrics['mock:mock-model']).toMatchObject({
        complaintCount: 1,
        complaintRate: 1,
        totalRequests: 1,
      });

      await brain.complete('A separate valid request should update the complaint rate.');
      expect(persistedMetrics['mock:mock-model']).toMatchObject({
        complaintCount: 1,
        complaintRate: 0.5,
        totalRequests: 2,
      });

      const reloadedBrain = new BrainService();
      const reloadedMetrics = await reloadedBrain.getPerformanceMetricsForModel('mock-model', 'mock');
      expect(reloadedMetrics).toMatchObject({ complaintCount: 1, complaintRate: 0.5 });
      await expect(brain.recordComplaint('unknown-request')).resolves.toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('logs only completed provider calls with their resolved model and provider', async () => {
    await brain.complete('logging must use resolved provider metadata');

    const completionLogs = brain.getLogs().filter((entry) => entry.type === 'completion');
    expect(completionLogs).toHaveLength(1);
    expect(completionLogs[0]).toMatchObject({
      model: 'mock-model',
      provider: 'mock',
      success: true,
      durationMs: expect.any(Number),
    });
    expect(completionLogs.some((entry) => entry.model === 'auto')).toBe(false);
  });

  it('persists brain log to artifacts so history survives a restart', async () => {
    let brainLogDocument: Record<string, unknown> | null = null;
    let documentExists = false;
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method || 'GET';
      if (url.endsWith('/api/artifacts/brain/logs')) {
        if (method === 'POST') {
          documentExists = true;
          const logEntries = (brainLogDocument?.entries as unknown[] | undefined) || [];
          brainLogDocument = { entries: [JSON.parse(String(init?.body)), ...logEntries] };
          return { ok: true, status: 201, json: async () => ({ accepted: true }) } as Response;
        }
        return { ok: true, status: 200, json: async () => ({ entries: brainLogDocument?.entries || [] }) } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });

    try {
      const firstBrain = new BrainService();
      await firstBrain.complete('a persisted log entry');
      // saveBrainLog is fire-and-forgive; let the microtask flush.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(documentExists).toBe(true);
      const entries = (brainLogDocument as { entries: unknown[] } | null)?.entries;
      expect(Array.isArray(entries) && entries.length).toBeGreaterThan(0);
      expect(((entries as unknown[])[0] as { type: string }).type).toBe('completion');

      const reloadedBrain = new BrainService();
      await reloadedBrain.initialize();
      const reloadedLogs = reloadedBrain.getLogs();
      expect(reloadedLogs.length).toBeGreaterThan(0);
      expect(reloadedLogs[0].type).toBe('completion');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('does not retry a provider after credit exhaustion and records the cause once', async () => {
    mockProviderInstance.failure = new Error(
      '402 {"error":"You have no remaining credits for this provider"}',
    );

    await expect(brain.complete('credit exhaustion should stop provider retries')).rejects.toThrow(
      'no remaining credits',
    );

    expect(mockProviderInstance.calls).toBe(1);
    const errors = brain.getLogs().filter((entry) => entry.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].error).toContain('no remaining credits');
  });

  it('tries another provider after the selected provider runs out of credits', async () => {
    mockProviderInstance.failure = new Error(
      '402 {"error":"Your organization has no remaining credits"}',
    );
    const fallbackProvider = {
      id: 'backup',
      name: 'Backup Provider',
      info: {
        id: 'backup',
        name: 'Backup Provider',
        apiBase: 'http://backup',
        hasApiKey: true,
        openAICompatible: true,
      },
      isAvailable: () => true,
      listModels: async () => [{
        id: 'mock-model',
        capabilities: ['chat', 'reasoning'],
        maxTokens: 128000,
        costPer1kTokens: 0.2,
      }],
      complete: jest.fn(async () => ({
        content: 'completed through backup',
        model: 'mock-model',
        provider: 'backup',
        tokensUsed: 12,
      })),
    } satisfies LLMProvider;
    mockProviderInstances.push(fallbackProvider);
    brain = new BrainService();

    const result = await brain.complete(
      'Try another provider after the preferred model runs out of credits',
    );

    expect(result).toMatchObject({
      content: 'completed through backup',
      model: 'mock-model',
      provider: 'backup',
    });
    expect(mockProviderInstance.calls).toBe(1);
    expect(fallbackProvider.complete).toHaveBeenCalledTimes(1);
  });

  it('continues to the next model when a provider restricts one model to agentic harnesses', async () => {
    const attemptedModels: string[] = [];
    const openRouterProvider = {
      id: 'openrouter',
      name: 'OpenRouter',
      info: {
        id: 'openrouter',
        name: 'OpenRouter',
        apiBase: 'https://openrouter.ai/api/v1',
        hasApiKey: true,
        openAICompatible: true,
      },
      isAvailable: () => true,
      listModels: async () => [
        { id: 'restricted-free-model:free', capabilities: ['chat'], maxTokens: 8192, costPer1kTokens: 0 },
        { id: 'available-paid-model', capabilities: ['chat'], maxTokens: 8192, costPer1kTokens: 10 },
      ],
      complete: async (req: CompletionRequest) => {
        attemptedModels.push(req.model);
        if (req.model === 'restricted-free-model:free') {
          throw new Error(
            '[openrouter] completion failed: 403 {"error":{"message":"restricted-free-model:free is only available on agentic harnesses"}}',
          );
        }
        return {
          content: 'completed through the next OpenRouter model',
          model: req.model,
          provider: 'openrouter',
          tokensUsed: 12,
        };
      },
    } satisfies LLMProvider;
    mockProviderInstances.splice(0, mockProviderInstances.length, openRouterProvider);

    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method || 'GET';
      if (url.endsWith('/api/artifacts/documents/llm-config')) {
        return { ok: true, json: async () => ({ data: { freeModelsOnly: false } }) } as Response;
      }
      if (url.endsWith('/api/artifacts/documents/model-performance-metrics')) {
        return { ok: false, status: 404, json: async () => ({}), text: async () => 'Document not found' } as Response;
      }
      if (url.endsWith('/api/artifacts/documents') && method === 'POST') {
        return { ok: true, status: 201, json: async () => ({}) } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });

    try {
      const routingBrain = new BrainService();
      const options = { routingSessionId: 'mission-openrouter-model-fallback' };
      const result = await routingBrain.complete('Help me with a chat response', options);

      expect(result).toMatchObject({
        content: 'completed through the next OpenRouter model',
        model: 'available-paid-model',
        provider: 'openrouter',
      });

      const followUp = await routingBrain.complete('Continue the chat response', options);
      expect(followUp.model).toBe('available-paid-model');
      expect(attemptedModels).toEqual([
        'restricted-free-model:free',
        'available-paid-model',
        'available-paid-model',
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

});
