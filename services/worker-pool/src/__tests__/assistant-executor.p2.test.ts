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

describe('AssistantExecutor (part 2)', () => {
  let executor: AssistantExecutor;
  let knowledgeService: KnowledgeService;
  beforeEach(async () => {
    knowledgeService = new KnowledgeService(createTestArtifactsService());
    executor = new AssistantExecutor(knowledgeService);
  });
  describe('knowledge injection budgeting', () => {
    beforeEach(() => {
      (global.fetch as jest.Mock).mockImplementation(async (_url: any, init: any) => {
        const body = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            content: `[Brain says] ${body.systemPrompt}`,
            model: 'brain-selected-model',
            provider: 'openrouter',
            tokensUsed: 42,
          }),
          text: async () => '',
        } as any;
      });
    });

    afterEach(() => {
      delete process.env.KNOWLEDGE_BUDGET_CHARS;
    });

    const definitionFor = (id: string, name: string): AssistantDefinition => ({
      id,
      tenantId: 'tenant-1',
      name,
      description: 'Knowledge budgeting test assistant',
      systemPrompt: 'You are a helpful assistant.',
      tools: [],
      metadata: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    it('injects every entry at today\'s volumes (small set under budget)', async () => {
      await knowledgeService.publish({
        id: 'legal-1',
        title: 'Contract Rules',
        content: 'Always cite the governing law.',
        assistantId: 'legal-advisor',
        scope: 'assistant',
        origin: 'authored',
        tags: ['legal'],
      }, 'tenant-1');
      await knowledgeService.publish({
        id: 'shared-1',
        title: 'Tone Guide',
        content: 'Be concise and precise.',
        assistantId: null,
        scope: 'shared',
        origin: 'authored',
        tags: ['tone'],
      }, 'tenant-1');

      const result = await executor.execute(definitionFor('legal-advisor', 'Legal Advisor'), 'Draft a summary');

      expect(result.success).toBe(true);
      expect(result.output).toContain('### Contract Rules');
      expect(result.output).toContain('Always cite the governing law.');
      expect(result.output).toContain('### Tone Guide');
      expect(result.output).toContain('Be concise and precise.');
    });

    it('ranks tag-matched entries first and drops entries beyond the budget', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      process.env.KNOWLEDGE_BUDGET_CHARS = '900';
      jest.useFakeTimers();
      try {
        await knowledgeService.publish({
          id: 'kb-tag',
          title: 'Legal Rules',
          content: 'G'.repeat(300),
          assistantId: 'legal-advisor',
          scope: 'assistant',
          origin: 'authored',
          tags: ['legal'],
        }, 'tenant-1');
        jest.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        await knowledgeService.publish({
          id: 'kb-older',
          title: 'Older Notes',
          content: 'R'.repeat(300),
          assistantId: null,
          scope: 'shared',
          origin: 'acquired',
        }, 'tenant-1');
        jest.setSystemTime(new Date('2026-01-02T00:00:00Z'));
        await knowledgeService.publish({
          id: 'kb-newer',
          title: 'Newer Notes',
          content: 'O'.repeat(300),
          assistantId: null,
          scope: 'shared',
          origin: 'acquired',
        }, 'tenant-1');

        const result = await executor.execute(definitionFor('legal-advisor', 'Legal Advisor'), 'Draft a summary');

        expect(result.success).toBe(true);
        expect(result.output).toContain('### Legal Rules');
        expect(result.output).toContain('### Newer Notes');
        expect(result.output).not.toContain('### Older Notes');
        expect(warnSpy).toHaveBeenCalledWith(
          expect.objectContaining({ droppedCount: 1, dropped: [expect.objectContaining({ id: 'kb-older' })] }),
          'Knowledge injection budget: dropped low-ranked entries',
        );
      } finally {
        warnSpy.mockRestore();
        jest.useRealTimers();
      }
    });

    it('still injects the top entry when it alone exceeds the budget', async () => {
      process.env.KNOWLEDGE_BUDGET_CHARS = '100';
      await knowledgeService.publish({
        id: 'kb-huge',
        title: 'Huge Entry',
        content: 'H'.repeat(500),
        assistantId: null,
        scope: 'shared',
        origin: 'authored',
      }, 'tenant-1');

      const result = await executor.execute(definitionFor('any-advisor', 'Any Advisor'), 'Draft a summary');

      expect(result.success).toBe(true);
      expect(result.output).toContain('### Huge Entry');
    });
  });
});
