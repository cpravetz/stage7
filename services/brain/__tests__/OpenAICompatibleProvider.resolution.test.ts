import { OpenAICompatibleProvider, OpenAICompatibleConfig } from '../src/providers/OpenAICompatibleProvider';
import type { CompletionRequest } from '../src/providers/Provider';

const mockFetchProvider = jest.fn();

jest.mock('../src/utils/providerFetch', () => ({
  fetchProvider: (...args: unknown[]) => mockFetchProvider(...args),
  providerTimeoutMs: 30000,
}));

function providerWith(payload: unknown, id = 'testprovider', extra: Partial<OpenAICompatibleConfig> = {}) {
  mockFetchProvider.mockResolvedValue({ ok: true, json: async () => payload });
  return new OpenAICompatibleProvider({
    id,
    name: id,
    apiBase: 'https://example.test/v1',
    apiKey: 'key',
    defaultModels: [],
    listModelsPath: '/models',
    ...extra,
  });
}

describe('OpenAICompatibleProvider completion endpoint discovery', () => {
  beforeEach(() => mockFetchProvider.mockReset());

  const completion = { choices: [{ message: { content: 'hello' } }], usage: { completion_tokens: 3, prompt_tokens: 4 } };

  it('omits input_format/output_format when the model does not advertise them', async () => {
    // Mistral and other gateways reject unknown body fields with 422
    // "extra inputs are not permitted", so formats must only be sent when the
    // model's own catalog entry says it supports them.
    mockFetchProvider.mockImplementation(async (url: string, init: any) => {
      if (url.endsWith('/models')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'mistral-large-latest', capabilities: { completion_chat: true } }] }) };
      }
      const body = JSON.parse(init.body);
      expect(body.input_format).toBeUndefined();
      expect(body.output_format).toBeUndefined();
      return { ok: true, status: 200, json: async () => completion };
    });

    const provider = new OpenAICompatibleProvider({
      id: 'mistral',
      name: 'Mistral',
      apiBase: 'https://example.test/v1',
      apiKey: 'key',
      defaultModels: [],
      listModelsPath: '/models',
    });

    await provider.complete({
      model: 'mistral-large-latest',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 16,
      temperature: 0,
      inputFormat: 'json',
      outputFormat: 'json',
    });
  });

  it('sends input_format/output_format only when the model advertises support', async () => {
    mockFetchProvider.mockImplementation(async (url: string, init: any) => {
      if (url.endsWith('/models')) {
        return { ok: true, status: 200, json: async () => ({ data: [{
          id: 'json-model',
          input_format: ['json', 'text'],
          output_format: ['json', 'text'],
        }] }) };
      }
      const body = JSON.parse(init.body);
      expect(body.input_format).toBe('json');
      expect(body.output_format).toBe('json');
      return { ok: true, status: 200, json: async () => completion };
    });

    const provider = new OpenAICompatibleProvider({
      id: 'gateway',
      name: 'Gateway',
      apiBase: 'https://example.test/v1',
      apiKey: 'key',
      defaultModels: [],
      listModelsPath: '/models',
    });

    await provider.complete({
      model: 'json-model',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 16,
      temperature: 0,
      inputFormat: 'json',
      outputFormat: 'json',
    });
  });

  it('omits a format the model does not advertise even when other formats are supported', async () => {
    mockFetchProvider.mockImplementation(async (url: string, init: any) => {
      if (url.endsWith('/models')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'partial-model', output_format: ['json'] }] }) };
      }
      const body = JSON.parse(init.body);
      expect(body.input_format).toBeUndefined();
      expect(body.output_format).toBe('json');
      return { ok: true, status: 200, json: async () => completion };
    });

    const provider = new OpenAICompatibleProvider({
      id: 'gateway',
      name: 'Gateway',
      apiBase: 'https://example.test/v1',
      apiKey: 'key',
      defaultModels: [],
      listModelsPath: '/models',
    });

    await provider.complete({
      model: 'partial-model',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 16,
      temperature: 0,
      inputFormat: 'json',
      outputFormat: 'json',
    });
  });

  it('omits formats entirely when the catalog is unknown (defaults fallback)', async () => {
    // listModelsPath returns a non-OK response, so the provider falls back to
    // defaultModels, which carry no format metadata. Formats must still be
    // omitted rather than sent blindly.
    mockFetchProvider.mockImplementation(async (url: string, init: any) => {
      if (url.includes('/models')) {
        return { ok: false, status: 500, text: async () => 'boom' };
      }
      const body = JSON.parse(init.body);
      expect(body.input_format).toBeUndefined();
      expect(body.output_format).toBeUndefined();
      return { ok: true, status: 200, json: async () => completion };
    });

    const provider = new OpenAICompatibleProvider({
      id: 'mistral',
      name: 'Mistral',
      apiBase: 'https://example.test/v1',
      apiKey: 'key',
      defaultModels: [{ id: 'mistral-large-latest', capabilities: ['chat'], maxTokens: 8192, costPer1kTokens: 0 }],
    });

    await provider.complete({
      model: 'mistral-large-latest',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 16,
      temperature: 0,
      inputFormat: 'json',
      outputFormat: 'json',
    });
  });

  it('keeps provider reasoning separate from the answer content', async () => {
    const result = await providerWith({
      choices: [{
        message: {
          content: 'The final answer.',
          reasoning: 'The model reasoning.',
        },
      }],
    }).complete({
      model: 'some-model',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 16,
      temperature: 0,
    });

    expect(result.content).toBe('The final answer.');
    expect(result.reasoning).toBe('The model reasoning.');
  });

  it('does not promote a reasoning-only response to answer content', async () => {
    const result = await providerWith({
      choices: [{ message: { reasoning: 'The model reasoning.' } }],
    }).complete({
      model: 'some-model',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 16,
      temperature: 0,
    });

    expect(result.content).toBe('');
    expect(result.reasoning).toBe('The model reasoning.');
  });

  it('finds the chat route when the configured one does not exist', async () => {
    // A gateway that serves the API under a different prefix must still work
    // instead of failing with an unhelpful "page not found".
    mockFetchProvider.mockImplementation(async (url: string) => {
      if (url === 'https://example.test/v1/chat/completions') {
        return { ok: true, status: 200, json: async () => completion };
      }
      return { ok: false, status: 404, text: async () => '404 page not found' };
    });

    const provider = new OpenAICompatibleProvider({
      id: 'requesty',
      name: 'Requesty',
      apiBase: 'https://example.test/v1',
      apiKey: 'key',
      defaultModels: [],
      chatCompletionsPath: '/chat',
    });

    const result = await provider.complete({
      model: 'some-model',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 16,
      temperature: 0,
    });

    expect(result.content).toBe('hello');
    const probed = mockFetchProvider.mock.calls.map((call) => call[0]);
    expect(probed).toContain('https://example.test/v1/chat');
    expect(probed).toContain('https://example.test/v1/chat/completions');
  });

  it('probes the version prefixed route when the base has no version', async () => {
    mockFetchProvider.mockImplementation(async (url: string) => {
      if (url === 'https://example.test/v1/chat/completions') {
        return { ok: true, status: 200, json: async () => completion };
      }
      return { ok: false, status: 404, text: async () => '404 page not found' };
    });

    const provider = new OpenAICompatibleProvider({
      id: 'gateway',
      name: 'Gateway',
      apiBase: 'https://example.test',
      apiKey: 'key',
      defaultModels: [],
    });

    const result = await provider.complete({
      model: 'some-model',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 16,
      temperature: 0,
    });

    expect(result.content).toBe('hello');
    expect(mockFetchProvider.mock.calls.map((call) => call[0])).toContain(
      'https://example.test/v1/chat/completions',
    );
  });

  it('remembers the route that answered for later calls', async () => {
    mockFetchProvider.mockImplementation(async (url: string) => {
      if (url === 'https://example.test/v1/chat/completions') {
        return { ok: true, status: 200, json: async () => completion };
      }
      return { ok: false, status: 404, text: async () => '404 page not found' };
    });

    const provider = new OpenAICompatibleProvider({
      id: 'gateway',
      name: 'Gateway',
      apiBase: 'https://example.test/v1',
      apiKey: 'key',
      defaultModels: [],
      chatCompletionsPath: '/chat',
    });

    const request: CompletionRequest = {
      model: 'some-model',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 16,
      temperature: 0,
    };
    await provider.complete(request);
    mockFetchProvider.mockClear();
    await provider.complete(request);

    // The second call goes straight to the route that answered.
    expect(mockFetchProvider.mock.calls.map((call) => call[0])).toEqual([
      'https://example.test/v1/chat/completions',
    ]);
  });

  it('reports the routes it tried when none of them serve the request', async () => {
    mockFetchProvider.mockResolvedValue({ ok: false, status: 404, text: async () => '404 page not found' });

    const provider = new OpenAICompatibleProvider({
      id: 'requesty',
      name: 'Requesty',
      apiBase: 'https://example.test/v1',
      apiKey: 'key',
      defaultModels: [],
      chatCompletionsPath: '/chat',
    });

    await expect(
      provider.complete({
        model: 'some-model',
        messages: [{ role: 'user', content: 'hi' }],
        maxTokens: 16,
        temperature: 0,
      }),
    ).rejects.toThrow(/REQUESTY_CHAT_PATH/);
  });

  it('does not probe other routes when the server reports a non routing error', async () => {
    mockFetchProvider.mockResolvedValue({ ok: false, status: 402, text: async () => 'insufficient credits' });

    const provider = new OpenAICompatibleProvider({
      id: 'requesty',
      name: 'Requesty',
      apiBase: 'https://example.test/v1',
      apiKey: 'key',
      defaultModels: [],
    });

    await expect(
      provider.complete({
        model: 'some-model',
        messages: [{ role: 'user', content: 'hi' }],
        maxTokens: 16,
        temperature: 0,
      }),
    ).rejects.toThrow(/402/);
    expect(mockFetchProvider).toHaveBeenCalledTimes(1);
  });
});
