import { AssistantExecutor } from '../services/AssistantExecutor';
import { KnowledgeService } from '../services/KnowledgeService';
import { AssistantDefinition, MCPToolCall, logger } from '@stage7/shared';
import type { SpendLimitRefusalPayload } from '@stage7/shared';
import { validateCatalogIntegrity } from '../routes/assistants';
import { createTestArtifactsService } from './testArtifactsService';

const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = jest.fn(async (url: any, init: any) => {
    const urlStr = String(url);
    if (urlStr.includes('/api/brain/complete')) {
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: `[Brain says] ${body.prompt}`,
          model: 'brain-selected-model',
          provider: 'openrouter',
          tokensUsed: 42,
        }),
        text: async () => '',
      } as any;
    }
    if (urlStr.includes('/api/tool-executor/tools/execute')) {
      const body = JSON.parse(init.body);
      const toolName = body.name || 'tool';
      if (toolName === 'unknown_tool') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'failed',
            toolId: body.id,
            error: `Unsupported tool type: ${body.type}. Register a real executor for this tool.`,
          }),
          text: async () => '',
        } as any;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'completed',
          toolId: body.id,
          output: { message: `Executed ${toolName}`, args: body.input },
        }),
        text: async () => '',
      } as any;
    }
    return originalFetch(url, init);
  });
});
afterAll(() => {
  global.fetch = originalFetch;
});

describe('Catalog validation', () => {
  it('should detect orphaned tool bindings in catalog', () => {
    const catalog = [
      {
        id: 'good-assistant',
        tools: [
          { name: 'real-tool', description: 'A real tool', inputSchema: { type: 'object', properties: { x: { type: 'string' } } } },
        ],
      },
      {
        id: 'bad-assistant',
        tools: [
          { name: 'orphan-stub', description: 'Run orphan-stub', inputSchema: { type: 'object', properties: {} } },
        ],
      },
    ];

    const result = validateCatalogIntegrity(catalog as any);
    expect(result.valid).toBe(false);
    expect(result.orphaned).toContain('bad-assistant:orphan-stub');
  });

  it('should pass validation for clean catalog without orphaned bindings', () => {
    const catalog = [
      {
        id: 'clean-assistant',
        tools: [
          { name: 'real-tool', description: 'A real tool with real description', inputSchema: { type: 'object', properties: { x: { type: 'string' } } } },
        ],
      },
    ];

    const result = validateCatalogIntegrity(catalog as any);
    expect(result.valid).toBe(true);
    expect(result.orphaned).toHaveLength(0);
  });
});

describe('brain spend-limit refusal propagation (OD-5 finding B)', () => {
  const definition: AssistantDefinition = {
    id: 'assistant-capped',
    tenantId: 'tenant-1',
    name: 'Capped Assistant',
    description: 'An assistant whose owner is capped',
    systemPrompt: 'You are a helpful assistant.',
    tools: [],
    metadata: {},
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  let executor: AssistantExecutor;

  beforeEach(async () => {
    executor = new AssistantExecutor(new KnowledgeService(createTestArtifactsService()));
  });

  function mockBrain(status: number, body: unknown): () => void {
    const defaultImpl = (global.fetch as jest.Mock).getMockImplementation();
    (global.fetch as jest.Mock).mockImplementation(async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/brain/embeddings')) {
        return { ok: true, status: 200, json: async () => ({ available: false }), text: async () => '' } as any;
      }
      if (urlStr.includes('/api/brain/complete')) {
        const text = typeof body === 'string' ? body : JSON.stringify(body);
        return { ok: status < 400, status, statusText: 'Too Many Requests', json: async () => body, text: async () => text } as any;
      }
      return originalFetch(url, {});
    });
    return () => (global.fetch as jest.Mock).mockImplementation(defaultImpl);
  }

  it('carries the Brain 429 refusal contract on the failed result', async () => {
    const REFUSAL = {
      error: 'SPEND_LIMIT_REACHED',
      userId: 'usr_owner',
      period: 'month',
      limit: 25,
      spent: 25.03,
      periodEnd: '2026-12-01T00:00:00.000Z',
    };
    const restore = mockBrain(429, REFUSAL);
    try {
      const result = await executor.execute(definition, 'Hello');
      expect(result.success).toBe(false);
      expect(result.spendRefusal).toEqual(REFUSAL);
      expect(result.error).toContain('spending limit');
    } finally {
      restore();
    }
  });

  it('does not fabricate a refusal from a malformed 429 body', async () => {
    const restore = mockBrain(429, { error: 'SPEND_LIMIT_REACHED' });
    try {
      const result = await executor.execute(definition, 'Hello');
      expect(result.success).toBe(false);
      expect(result.spendRefusal).toBeUndefined();
      expect(result.error).toContain('Brain returned 429');
    } finally {
      restore();
    }
  });

  it('leaves non-429 brain failures untouched', async () => {
    const restore = mockBrain(503, { error: 'provider down' });
    try {
      const result = await executor.execute(definition, 'Hello');
      expect(result.success).toBe(false);
      expect(result.spendRefusal).toBeUndefined();
      expect(result.error).toContain('Brain returned 503');
    } finally {
      restore();
    }
  });
});

describe('executeToolCall spend-refusal surfacing (OD-5 finding B)', () => {
  const REFUSAL: SpendLimitRefusalPayload = {
    error: 'SPEND_LIMIT_REACHED',
    userId: 'usr_owner',
    period: 'month',
    limit: 25,
    spent: 25.03,
    periodEnd: '2026-12-01T00:00:00.000Z',
  };

  let executor: AssistantExecutor;

  beforeEach(async () => {
    executor = new AssistantExecutor(new KnowledgeService(createTestArtifactsService()));
  });

  function mockToolExecutor(status: number, body: string): () => void {
    const defaultImpl = (global.fetch as jest.Mock).getMockImplementation();
    (global.fetch as jest.Mock).mockImplementation(async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/tool-executor/tools/execute')) {
        return new Response(body, {
          status,
          statusText: status === 429 ? 'Too Many Requests' : 'Internal Server Error',
          headers: { 'Content-Type': 'application/json' },
        }) as any;
      }
      return defaultImpl!(url, init);
    });
    return () => (global.fetch as jest.Mock).mockImplementation(defaultImpl);
  }

  it('surfaces the tool-executor 429 contract as spendRefusal', async () => {
    const restore = mockToolExecutor(429, JSON.stringify(REFUSAL));
    try {
      const result = await executor.executeToolCall({ name: 'reasoner', arguments: {} }, 'assistant-capped');
      expect(result.isError).toBe(true);
      expect(result.spendRefusal).toEqual(REFUSAL);
    } finally {
      restore();
    }
  });

  it('does not fabricate a refusal from a malformed 429 body', async () => {
    const restore = mockToolExecutor(429, JSON.stringify({ error: 'SPEND_LIMIT_REACHED' }));
    try {
      const result = await executor.executeToolCall({ name: 'reasoner', arguments: {} }, 'assistant-capped');
      expect(result.isError).toBe(true);
      expect(result.spendRefusal).toBeUndefined();
      expect(result.content[0].text).toContain('Tool executor returned 429');
    } finally {
      restore();
    }
  });

  it('keeps non-429 tool-executor failures plain', async () => {
    const restore = mockToolExecutor(500, JSON.stringify({ success: false, error: 'boom' }));
    try {
      const result = await executor.executeToolCall({ name: 'reasoner', arguments: {} }, 'assistant-capped');
      expect(result.isError).toBe(true);
      expect(result.spendRefusal).toBeUndefined();
      expect(result.content[0].text).toContain('Tool executor returned 500');
    } finally {
      restore();
    }
  });
});


describe('chat-driven user identity on skill runs (OD-25 review F2)', () => {
  let executor: AssistantExecutor;

  beforeEach(() => {
    executor = new AssistantExecutor(new KnowledgeService(createTestArtifactsService()));
  });

  const identityDefinition: AssistantDefinition = {
    id: 'assistant-identity',
    tenantId: 'tenant-1',
    name: 'Identity Assistant',
    description: 'An assistant whose chat runs must scope to the acting user',
    systemPrompt: 'You are a helpful assistant.',
    tools: [],
    metadata: {},
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  /** Mocks the brain to answer one tool call then a final answer; captures
   * every header the executor sends to tool-executor. */
  function mockChatWithToolCall(toolExecutorHeaders: Array<Record<string, unknown>>): () => void {
    const defaultImpl = (global.fetch as jest.Mock).getMockImplementation();
    let brainCalls = 0;
    (global.fetch as jest.Mock).mockImplementation(async (url: unknown, init: unknown) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/brain/complete')) {
        brainCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            content: brainCalls === 1
              ? '{"tool":"get_weather","args":{"location":"NYC"}}'
              : 'All done.',
            tokensUsed: 3,
          }),
          text: async () => '',
        } as unknown as Response;
      }
      if (urlStr.includes('/api/tool-executor/tools/execute')) {
        const initHeaders = ((init as { headers?: Record<string, unknown> }).headers || {}) as Record<string, unknown>;
        toolExecutorHeaders.push(initHeaders);
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: 'completed', toolId: 'tool-1', output: { ok: true } }),
          text: async () => '',
        } as unknown as Response;
      }
      return defaultImpl!(url, init);
    });
    return () => (global.fetch as jest.Mock).mockImplementation(defaultImpl);
  }

  it('a chat-driven run forwards the acting user, so tool-executor scopes it to their root — not _system', async () => {
    const headers: Array<Record<string, unknown>> = [];
    const restore = mockChatWithToolCall(headers);
    try {
      const result = await executor.execute(identityDefinition, 'Run the weather skill', undefined, 'user-alice');

      expect(result.success).toBe(true);
      expect(headers).toHaveLength(1);
      expect(headers[0]['x-stage7-user-id']).toBe('user-alice');
      // Same header the direct gateway path uses — one scoping rule downstream.
      expect(headers[0]['X-Assistant-Id']).toBe(identityDefinition.id);
    } finally {
      restore();
    }
  });

  it('fails closed ownerless with a loud log when the chat path has no verified user binding', async () => {
    const headers: Array<Record<string, unknown>> = [];
    const restore = mockChatWithToolCall(headers);
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      // No userId anywhere in the chain: the run must not invent an owner.
      const result = await executor.execute(identityDefinition, 'Run the weather skill');

      expect(result.success).toBe(true);
      expect(headers).toHaveLength(1);
      expect(headers[0]['x-stage7-user-id']).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ toolName: 'get_weather' }),
        expect.stringContaining('no verified user binding'),
      );
    } finally {
      warnSpy.mockRestore();
      restore();
    }
  });

  it('forwards the acting user on direct skill-run dispatch too', async () => {
    const headers: Array<Record<string, unknown>> = [];
    const restore = mockChatWithToolCall(headers);
    try {
      const result = await executor.executeToolCall(
        { name: 'get_weather', arguments: { location: 'NYC' } },
        identityDefinition.id,
        undefined,
        'user-bob',
      );

      expect(result.isError).toBeUndefined();
      expect(headers).toHaveLength(1);
      expect(headers[0]['x-stage7-user-id']).toBe('user-bob');
    } finally {
      restore();
    }
  });
});
